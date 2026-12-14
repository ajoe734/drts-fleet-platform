import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDriverClient } from "@drts/api-client";

const {
  mockState,
  getPlatformPresence,
  post,
  focusCallbacks,
  cacheClearHandlers,
} = vi.hoisted(() => ({
  mockState: {
    currentDriverId: "driver-sync-001",
    accountsByDriver: new Map<string, string | null>(),
    customClient: null as ReturnType<typeof createDriverClient> | null,
    bindCalls: 0,
    unbindCalls: 0,
    getCalls: 0,
  },
  getPlatformPresence: vi.fn(),
  post: vi.fn(),
  focusCallbacks: new Set<() => void>(),
  cacheClearHandlers: new Set<() => void>(),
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
vi.mock("expo-router", () => ({
  Redirect: "Redirect",
  useFocusEffect: (cb: () => void) => {
    focusCallbacks.add(cb);
  },
}));
vi.mock("@drts/contracts", () => import("../../../../packages/contracts/src/platform-codes"));

vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => mockState.customClient ?? { getPlatformPresence, post },
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  isDriverIdentityProvisioned: () => true,
  registerProtectedCacheClearHandler: (handler: () => void) => {
    cacheClearHandlers.add(handler);
    return () => {
      cacheClearHandlers.delete(handler);
    };
  },
}));

vi.mock("@/lib/driver-locale-context", async () => {
  const { getDriverStringResources } = await import("../../lib/strings");
  return {
    useDriverLocale: () => "zh-TW",
    useDriverStringResources: () => getDriverStringResources("zh-TW"),
  };
});

import { PlatformBinding } from "../../components/platform-binding";
import PlatformPresenceScreen from "../../app/platform-presence";

type TestNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: (TestNode | string)[];
};

type Renderer = ReactTestRenderer & {
  root: { findAll(predicate: (node: TestNode) => boolean): TestNode[] };
};

function makeRecord(driverId: string, accountId: string | null) {
  const masked =
    accountId && accountId.length > 6
      ? `${accountId.slice(0, 2)}••••${accountId.slice(-4)}`
      : accountId
        ? "••"
        : null;
  return {
    driverId,
    platformCode: "forwarder_sandbox",
    status: "offline",
    bindingState: accountId ? "bound_offline" : "not_bound",
    accountId,
    maskedAccountId: masked,
    bindingEpoch: accountId ? `epoch-${driverId}` : null,
    driverSelfServiceBinding: true,
    availableActions: accountId
      ? [
          { action: "go_online", enabled: true, riskLevel: "medium" },
          { action: "unbind", enabled: true, requiresReason: true, riskLevel: "high" },
        ]
      : [{ action: "bind", enabled: true, riskLevel: "medium" }],
    eligibility: accountId ? "eligible" : "pending",
    reauthRequired: false,
    tokenExpiresAt: null,
    lastOnlineAt: null,
    lastOfflineAt: null,
    lastHeartbeatAt: null,
    updatedAt: "2026-12-13T08:00:00Z",
    canReceiveOrders: false,
  };
}

function makeSummary(driverId: string, accountId: string | null) {
  const rec = makeRecord(driverId, accountId);
  return {
    driverId,
    presences: accountId ? [rec] : [],
    bindablePlatforms: [rec],
    adapterStatuses: [
      {
        platformCode: "forwarder_sandbox",
        status: "healthy",
        blockingReason: null,
        lastSyncAt: null,
      },
    ],
  };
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

function visibleTexts(screen: Renderer): string[] {
  return screen.root
    .findAll((node) => node.type === "Text")
    .map((node) => flattenChildren(node.props.children));
}

function findButtonByText(screen: Renderer, label: string): TestNode {
  const matches = screen.root.findAll(
    (node) =>
      (node.type === "TouchableOpacity" || node.type === "Pressable") &&
      typeof node.props.onPress === "function" &&
      !node.props.disabled &&
      flattenChildren(node.props.children).includes(label),
  );
  if (matches.length === 0) {
    throw new Error(`Button with label "${label}" not found`);
  }
  return matches[0]!;
}

function makeConflictError(status: number, code: string, message: string) {
  const err = new Error(`API error ${status}: ${JSON.stringify({ error: { code, message } })}`) as Error & {
    status: number;
    code: string;
  };
  err.status = status;
  err.code = code;
  return err;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function getConfirmSubmitLabel(buttonLabel: string): string {
  switch (buttonLabel) {
    case "綁定帳號":
      return "確認綁定";
    case "解除綁定":
      return "確認解除綁定";
    case "上線":
      return "確認切換平台上線";
    case "下線":
      return "確認切換平台下線";
    default:
      return buttonLabel;
  }
}

async function openConfirmationPanel(
  screen: Renderer,
  buttonLabel: string,
  reason = "切換帳號",
) {
  await act(async () => {
    (findButtonByText(screen, buttonLabel).props.onPress as () => void)();
  });
  if (buttonLabel === "解除綁定") {
    const inputs = screen.root.findAll((node) => node.type === "TextInput");
    const input = inputs[inputs.length - 1]!;
    await act(async () => {
      (input.props.onChangeText as (v: string) => void)(reason);
    });
  }
}

async function triggerConfirmedPress(
  screen: Renderer,
  buttonLabel: string,
  reason = "切換帳號",
) {
  await openConfirmationPanel(screen, buttonLabel, reason);
  const confirmLabel = getConfirmSubmitLabel(buttonLabel);
  await act(async () => {
    (findButtonByText(screen, confirmLabel).props.onPress as () => void)();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mockState.currentDriverId = "driver-sync-001";
  mockState.accountsByDriver.clear();
  mockState.customClient = null;
  mockState.bindCalls = 0;
  mockState.unbindCalls = 0;
  mockState.getCalls = 0;
  focusCallbacks.clear();
  cacheClearHandlers.clear();

  getPlatformPresence.mockReset().mockImplementation(async () => {
    mockState.getCalls += 1;
    const d = mockState.currentDriverId;
    return makeSummary(d, mockState.accountsByDriver.get(d) ?? null);
  });

  post.mockReset().mockImplementation(async (endpoint: string) => {
    const d = mockState.currentDriverId;
    const current = mockState.accountsByDriver.get(d) ?? null;
    if (endpoint === "/api/platform-presence/bind") {
      mockState.bindCalls += 1;
      if (current) {
        throw makeConflictError(409, "PLATFORM_ACCOUNT_ALREADY_BOUND", "Already bound");
      }
      const next = `sandbox-${d}`;
      mockState.accountsByDriver.set(d, next);
      return makeRecord(d, next);
    }
    if (endpoint === "/api/platform-presence/unbind") {
      mockState.unbindCalls += 1;
      if (!current) {
        throw makeConflictError(409, "PLATFORM_ACCOUNT_NOT_BOUND", "No forwarder_sandbox account is bound");
      }
      mockState.accountsByDriver.set(d, null);
      return makeRecord(d, null);
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  });
});

afterEach(() => {
  mockState.customClient = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Round 7 Finding 3: cross-tab platform binding synchronization & conflict recovery", () => {
  it("synchronizes bind/unbind bidirectionally across mounted Settings PlatformBinding and PlatformPresenceScreen without 409 lockup", async () => {
    let settingsBinding!: Renderer;
    let presenceScreen!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");
      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");

      // 1) Bind on Settings PlatformBinding -> mounted PlatformPresenceScreen immediately updates to bound_offline / 解除綁定.
      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await flush();

      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(settingsBinding)).toContain("已綁定．離線");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("離線");

      // 2) Unbind on mounted PlatformPresenceScreen -> mounted Settings PlatformBinding immediately updates to not_bound / 綁定帳號 (no 409 loop).
      await triggerConfirmedPress(presenceScreen, "解除綁定");
      await flush();

      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");
      expect(visibleTexts(presenceScreen)).toContain("尚未綁定");
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");
      expect(visibleTexts(settingsBinding)).toContain("尚未綁定");

      // 3) Re-bind on Settings PlatformBinding succeeds cleanly with no 409.
      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await flush();
      expect(mockState.accountsByDriver.get("driver-sync-001")).toBe("sandbox-driver-sync-001");
      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }
  });

  it("refreshes on focus return while preserving stale-GET epoch protection", async () => {
    let settingsBinding!: Renderer;
    let presenceScreen!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      expect(focusCallbacks.size).toBeGreaterThanOrEqual(2);

      // Simulate an out-of-order delayed GET from an earlier focus refresh.
      let resolveStaleGet!: (v: unknown) => void;
      getPlatformPresence.mockImplementationOnce(
        () => new Promise((resolve) => { resolveStaleGet = resolve; }),
      );
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });

      // Meanwhile user binds via PlatformBinding while stale GET is still pending.
      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await flush();

      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");

      // Late arrival of the pre-bind stale not_bound GET must NOT revert either mounted view.
      await act(async () => {
        resolveStaleGet(makeSummary("driver-sync-001", null));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }
  });

  it("recovers automatically from 409 bind/unbind conflict by refreshing state so the next tap succeeds", async () => {
    mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
    let settingsBinding!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    try {
      expect(visibleTexts(settingsBinding)).toContain("解除綁定");

      // External unbind happened without component knowing; tapping 解除綁定 hits 409 PLATFORM_ACCOUNT_NOT_BOUND.
      mockState.accountsByDriver.set("driver-sync-001", null);
      await triggerConfirmedPress(settingsBinding, "解除綁定");
      await flush();

      // After 409, component must have refreshed from server truth to show 綁定帳號.
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");

      // Next tap binds cleanly without getting stuck in 409.
      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await flush();
      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(mockState.accountsByDriver.get("driver-sync-001")).toBe("sandbox-driver-sync-001");

      // Reverse 409 conflict on PlatformPresenceScreen: screen thinks not_bound, backend already bound.
      mockState.accountsByDriver.set("driver-sync-001", null);
      let presenceScreen!: Renderer;
      await act(async () => {
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();
      try {
        expect(visibleTexts(presenceScreen)).toContain("綁定帳號");
        mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
        await triggerConfirmedPress(presenceScreen, "綁定帳號");
        await flush();

        // After 409 PLATFORM_ACCOUNT_ALREADY_BOUND, PlatformPresenceScreen auto-refreshes to 解除綁定,
        // and the next tap unbinds cleanly.
        expect(visibleTexts(presenceScreen)).toContain("解除綁定");
        await triggerConfirmedPress(presenceScreen, "解除綁定");
        await flush();
        expect(visibleTexts(presenceScreen)).toContain("綁定帳號");
        expect(mockState.accountsByDriver.get("driver-sync-001")).toBeNull();
      } finally {
        await act(async () => {
          presenceScreen.unmount();
        });
      }
    } finally {
      await act(async () => {
        settingsBinding.unmount();
      });
    }
  });

  it("isolates cross-tab sync events by driverId so mutations for another driver do not mutate the active view", async () => {
    mockState.currentDriverId = "driver-A";
    let screenA!: Renderer;
    await act(async () => {
      screenA = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    // Switch active driver identity for a second mounted component without clearing screenA's state.
    mockState.currentDriverId = "driver-B";
    let screenB!: Renderer;
    await act(async () => {
      screenB = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    try {
      expect(visibleTexts(screenA)).toContain("綁定帳號");
      expect(visibleTexts(screenB)).toContain("綁定帳號");

      // Bind driver-B -> screenA (driver-A) must stay not_bound / 綁定帳號.
      await triggerConfirmedPress(screenB, "綁定帳號");
      await flush();

      expect(visibleTexts(screenB)).toContain("解除綁定");
      expect(visibleTexts(screenA)).toContain("綁定帳號");
      expect(visibleTexts(screenA)).not.toContain("解除綁定");
    } finally {
      await act(async () => {
        screenA.unmount();
        screenB.unmount();
      });
    }
  });
});

describe("Round 9 Findings 2 & 4: session generation isolation on cache-clear and initial in-flight GET sync", () => {
  it("Finding 2 (both directions): invalidates in-flight prior-driver POST success/failure across logout cache-clear and lets the new driver poll, focus-refresh, and bind cleanly", async () => {
    // Direction 1: Driver A initiates bind on BOTH mounted screens (one at a time, holding POST promises),
    // logs out via cacheClearHandlers, switches to unbound Driver B, polls / focuses, then Driver A's POSTs resolve + next GET fails.
    mockState.currentDriverId = "driver-A";
    mockState.accountsByDriver.set("driver-A", null);
    mockState.accountsByDriver.set("driver-B", null);

    let settingsBinding!: Renderer;
    let presenceScreen!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      let resolveBindSettingsA!: (val: unknown) => void;
      let resolveBindPresenceA!: (val: unknown) => void;
      post
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveBindSettingsA = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveBindPresenceA = resolve;
            }),
        );

      await openConfirmationPanel(settingsBinding, "綁定帳號");
      await openConfirmationPanel(presenceScreen, "綁定帳號");
      await act(async () => {
        (findButtonByText(settingsBinding, "確認綁定").props.onPress as () => void)();
        (findButtonByText(presenceScreen, "確認綁定").props.onPress as () => void)();
      });

      // Logout / clear protected cache while Driver A's POSTs are still in flight, then switch to unbound Driver B.
      mockState.currentDriverId = "driver-B";
      await act(async () => {
        for (const handler of cacheClearHandlers) {
          handler();
        }
      });

      // Advance 15s polling on PlatformPresenceScreen and trigger focus return on PlatformBinding.
      await act(async () => {
        vi.advanceTimersByTime(15_000);
        for (const cb of focusCallbacks) cb();
      });
      await flush();

      expect(visibleTexts(settingsBinding)).toContain("尚未綁定");
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");
      expect(visibleTexts(settingsBinding)).not.toContain("處理中…");
      expect(visibleTexts(presenceScreen)).toContain("尚未綁定");
      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");
      expect(visibleTexts(presenceScreen)).not.toContain("處理中…");

      // Now deliver Driver A's held POST successes AND ensure the next GETs fail if triggered.
      const getsBeforeStalePost = getPlatformPresence.mock.calls.length;
      getPlatformPresence
        .mockRejectedValueOnce(new Error("transient network blip"))
        .mockRejectedValueOnce(new Error("transient network blip"));

      await act(async () => {
        resolveBindSettingsA(makeRecord("driver-A", "sandbox-driver-A"));
        resolveBindPresenceA(makeRecord("driver-A", "sandbox-driver-A"));
      });
      await flush();

      // Ignored stale POSTs must neither reconcile Driver A's record nor trigger follow-up GETs.
      expect(getPlatformPresence).toHaveBeenCalledTimes(getsBeforeStalePost);
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");
      expect(visibleTexts(settingsBinding)).not.toContain("解除綁定");
      expect(visibleTexts(settingsBinding)).not.toContain("已綁定．離線");
      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");
      expect(visibleTexts(presenceScreen)).not.toContain("解除綁定");

      // Even if Driver B's next GET fails right after, Driver B stays on unbound state (never A's state).
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");
      expect(visibleTexts(settingsBinding)).not.toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");
      expect(visibleTexts(presenceScreen)).not.toContain("解除綁定");

      // Repeat for Driver A POST failure (generic error & 409) while mounted as Driver B,
      // AND verify Driver A's late failure does not clear Driver B's active pending POST.
      let rejectUnbindSettingsA!: (err: unknown) => void;
      let rejectUnbindPresenceA!: (err: unknown) => void;
      let resolveBindDriverB!: (val: unknown) => void;
      mockState.currentDriverId = "driver-A";
      mockState.accountsByDriver.set("driver-A", "sandbox-driver-A");
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();
      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");

      post
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectUnbindSettingsA = reject;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectUnbindPresenceA = reject;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveBindDriverB = resolve;
            }),
        );

      await openConfirmationPanel(settingsBinding, "解除綁定");
      await openConfirmationPanel(presenceScreen, "解除綁定");
      await act(async () => {
        (findButtonByText(settingsBinding, "確認解除綁定").props.onPress as () => void)();
        (findButtonByText(presenceScreen, "確認解除綁定").props.onPress as () => void)();
      });

      mockState.currentDriverId = "driver-B";
      await act(async () => {
        for (const handler of cacheClearHandlers) {
          handler();
        }
      });
      await act(async () => {
        vi.advanceTimersByTime(15_000);
        for (const cb of focusCallbacks) cb();
      });
      await flush();
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");
      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");

      // Driver B starts a bind (in flight), then Driver A's held POSTs reject.
      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await act(async () => {
        rejectUnbindSettingsA(new Error("old driver A failure"));
        rejectUnbindPresenceA(makeConflictError(409, "PLATFORM_ACCOUNT_NOT_BOUND", "old 409"));
      });
      await flush();

      // Driver B must see NO old action error and Driver B's bind must still complete cleanly.
      expect(visibleTexts(settingsBinding).join("\n")).not.toContain("解除綁定失敗");
      expect(visibleTexts(presenceScreen).join("\n")).not.toContain("解除綁定失敗");
      mockState.accountsByDriver.set("driver-B", "sandbox-driver-B");
      await act(async () => {
        resolveBindDriverB(makeRecord("driver-B", "sandbox-driver-B"));
      });
      await flush();
      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }
  });

  it("Finding 4 (bidirectional + cross-driver isolation): catches cross-tab unbind during initial in-flight GET without leaking another driver's state", async () => {
    // Direction A: PlatformPresenceScreen is already loaded & bound; PlatformBinding mounts with initial GET #1 held.
    mockState.currentDriverId = "driver-r9-f4";
    mockState.accountsByDriver.set("driver-r9-f4", "sandbox-driver-r9-f4");

    let presenceScreen!: Renderer;
    await act(async () => {
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();
    expect(visibleTexts(presenceScreen)).toContain("解除綁定");

    let resolveInitialSettingsGet!: (val: unknown) => void;
    getPlatformPresence.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitialSettingsGet = resolve;
        }),
    );

    let settingsBinding!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
    });

    try {
      // Unbind on PlatformPresenceScreen while PlatformBinding's initial GET #1 is still in flight.
      await triggerConfirmedPress(presenceScreen, "解除綁定");
      await flush();
      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");

      // Focus returns to PlatformBinding, then stale bound GET #1 arrives, then 30s passes.
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();

      await act(async () => {
        resolveInitialSettingsGet(makeSummary("driver-r9-f4", "sandbox-driver-r9-f4"));
        vi.advanceTimersByTime(30_000);
      });
      await flush();

      expect(visibleTexts(settingsBinding)).toContain("尚未綁定");
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");
      expect(visibleTexts(settingsBinding)).not.toContain("解除綁定");

      // Tapping 綁定帳號 succeeds cleanly without 409.
      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await flush();
      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }

    // Direction B (reverse): PlatformBinding is loaded & bound; PlatformPresenceScreen mounts with initial GET #1 held.
    mockState.accountsByDriver.set("driver-r9-f4-rev", "sandbox-driver-r9-f4-rev");
    mockState.currentDriverId = "driver-r9-f4-rev";
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
    });
    await flush();
    expect(visibleTexts(settingsBinding)).toContain("解除綁定");

    let resolveInitialPresenceGet!: (val: unknown) => void;
    getPlatformPresence.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitialPresenceGet = resolve;
        }),
    );

    await act(async () => {
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    try {
      await triggerConfirmedPress(settingsBinding, "解除綁定");
      await flush();
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");

      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();

      await act(async () => {
        resolveInitialPresenceGet(makeSummary("driver-r9-f4-rev", "sandbox-driver-r9-f4-rev"));
        vi.advanceTimersByTime(30_000);
      });
      await flush();

      expect(visibleTexts(presenceScreen)).toContain("尚未綁定");
      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");
      expect(visibleTexts(presenceScreen)).not.toContain("解除綁定");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }

    // Cross-driver isolation during in-flight initial GET:
    // Driver A's PlatformBinding mounts with initial GET #1 held; Driver B binds in another view;
    // Driver A's component must NEVER display Driver B's bound state.
    mockState.currentDriverId = "driver-iso-A";
    mockState.accountsByDriver.set("driver-iso-A", null);
    let resolveIsoAGet!: (val: unknown) => void;
    getPlatformPresence.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveIsoAGet = resolve;
        }),
    );
    let screenIsoA!: Renderer;
    await act(async () => {
      screenIsoA = create(<PlatformBinding />) as Renderer;
    });

    mockState.currentDriverId = "driver-iso-B";
    mockState.accountsByDriver.set("driver-iso-B", null);
    let screenIsoB!: Renderer;
    await act(async () => {
      screenIsoB = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    try {
      // Switch mock GET identity back to driver-iso-A before driver-iso-B binds,
      // while post still runs for driver-iso-B (capturing driver-iso-B on screenIsoB).
      mockState.currentDriverId = "driver-iso-B";
      await openConfirmationPanel(screenIsoB, "綁定帳號");
      await act(async () => {
        const bindB = findButtonByText(screenIsoB, "確認綁定").props.onPress as () => void;
        mockState.currentDriverId = "driver-iso-A";
        // Ensure post uses driver-iso-B for screenIsoB's bind, then GET uses driver-iso-A.
        post.mockImplementationOnce(async () => {
          mockState.accountsByDriver.set("driver-iso-B", "sandbox-driver-iso-B");
          return makeRecord("driver-iso-B", "sandbox-driver-iso-B");
        });
        bindB();
      });
      await flush();

      await act(async () => {
        resolveIsoAGet(makeSummary("driver-iso-A", null));
      });
      await flush();

      expect(visibleTexts(screenIsoA)).toContain("尚未綁定");
      expect(visibleTexts(screenIsoA)).toContain("綁定帳號");
      expect(visibleTexts(screenIsoA)).not.toContain("解除綁定");
      expect(visibleTexts(screenIsoA)).not.toContain("已綁定．離線");
    } finally {
      await act(async () => {
        screenIsoA.unmount();
        screenIsoB.unmount();
      });
    }
  });
});

describe("Round 10 Finding 2: out-of-order cross-tab POST responses and uncertain recovery", () => {
  function hasEnabledButton(screen: Renderer, label: string): boolean {
    return (
      screen.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          typeof node.props.onPress === "function" &&
          !node.props.disabled &&
          flattenChildren(node.props.children).includes(label),
      ).length > 0
    );
  }

  function hasDisabledButton(screen: Renderer, label: string): boolean {
    return (
      screen.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          Boolean(node.props.disabled) &&
          flattenChildren(node.props.children).includes(label),
      ).length > 0
    );
  }

  it("Direction A (Settings unbind held -> Platform focus GET & bind -> delayed old unbind + 2 GET failures): never reverts to not_bound, disables uncertain actions, and recovers after retry", async () => {
    mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
    let settingsBinding!: Renderer;
    let presenceScreen!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");

      // Settings starts unbind: backend finishes unbind, but HTTP response is held in flight.
      let resolveOldSettingsUnbind!: (val: unknown) => void;
      post.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            mockState.unbindCalls += 1;
            mockState.accountsByDriver.set("driver-sync-001", null);
            resolveOldSettingsUnbind = resolve;
          }),
      );

      await triggerConfirmedPress(settingsBinding, "解除綁定");
      expect(mockState.accountsByDriver.get("driver-sync-001")).toBeNull();

      // PlatformPresenceScreen focuses -> GET sees not_bound -> user taps 綁定帳號 -> POST + both tabs refresh to bound_offline.
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();
      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");

      await triggerConfirmedPress(presenceScreen, "綁定帳號");
      await flush();
      expect(mockState.accountsByDriver.get("driver-sync-001")).toBe(
        "sandbox-driver-sync-001",
      );
      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");

      // Now deliver the delayed old Settings unbind response, and fail the next 2 GETs once.
      getPlatformPresence
        .mockRejectedValueOnce(new Error("transient network error 1"))
        .mockRejectedValueOnce(new Error("transient network error 2"));

      await act(async () => {
        resolveOldSettingsUnbind(makeRecord("driver-sync-001", null));
      });
      await flush();

      // Backend is bound_offline: neither tab may show 尚未綁定 or enabled 綁定帳號; uncertain action stays disabled until live GET succeeds.
      expect(mockState.accountsByDriver.get("driver-sync-001")).toBe(
        "sandbox-driver-sync-001",
      );
      expect(visibleTexts(settingsBinding)).not.toContain("尚未綁定");
      expect(visibleTexts(presenceScreen)).not.toContain("尚未綁定");
      expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(false);
      expect(hasEnabledButton(presenceScreen, "綁定帳號")).toBe(false);
      expect(hasDisabledButton(settingsBinding, "解除綁定")).toBe(true);
      expect(hasDisabledButton(presenceScreen, "解除綁定")).toBe(true);

      // Advance 30s: automatic/poll retry GETs succeed and restore enabled 解除綁定 on both tabs.
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await flush();

      expect(visibleTexts(settingsBinding)).toContain("已綁定．離線");
      expect(visibleTexts(presenceScreen)).toContain("離線");
      expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(true);
      expect(hasEnabledButton(presenceScreen, "解除綁定")).toBe(true);
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }
  });

  it("Direction B (Platform unbind held -> Settings focus GET & bind -> delayed old unbind + 2 GET failures): never reverts to not_bound, disables uncertain actions, and recovers after retry", async () => {
    mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
    let settingsBinding!: Renderer;
    let presenceScreen!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      let resolveOldPresenceUnbind!: (val: unknown) => void;
      post.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            mockState.unbindCalls += 1;
            mockState.accountsByDriver.set("driver-sync-001", null);
            resolveOldPresenceUnbind = resolve;
          }),
      );

      await triggerConfirmedPress(presenceScreen, "解除綁定");

      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");

      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await flush();
      expect(mockState.accountsByDriver.get("driver-sync-001")).toBe(
        "sandbox-driver-sync-001",
      );

      getPlatformPresence
        .mockRejectedValueOnce(new Error("transient network error 1"))
        .mockRejectedValueOnce(new Error("transient network error 2"));

      await act(async () => {
        resolveOldPresenceUnbind(makeRecord("driver-sync-001", null));
      });
      await flush();

      expect(visibleTexts(settingsBinding)).not.toContain("尚未綁定");
      expect(visibleTexts(presenceScreen)).not.toContain("尚未綁定");
      expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(false);
      expect(hasEnabledButton(presenceScreen, "綁定帳號")).toBe(false);
      expect(hasDisabledButton(settingsBinding, "解除綁定")).toBe(true);
      expect(hasDisabledButton(presenceScreen, "解除綁定")).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await flush();

      expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(true);
      expect(hasEnabledButton(presenceScreen, "解除綁定")).toBe(true);
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }
  });

  it("Reverse action order (both directions: bind held -> other tab unbinds -> delayed old bind + 2 GET failures): never shows enabled 解除綁定 and recovers to 綁定帳號", async () => {
    for (const starter of ["settings", "presence"] as const) {
      mockState.accountsByDriver.set("driver-sync-001", null);
      let settingsBinding!: Renderer;
      let presenceScreen!: Renderer;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        const firstTab = starter === "settings" ? settingsBinding : presenceScreen;
        const secondTab = starter === "settings" ? presenceScreen : settingsBinding;

        let resolveOldBind!: (val: unknown) => void;
        post.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              mockState.bindCalls += 1;
              mockState.accountsByDriver.set(
                "driver-sync-001",
                "sandbox-driver-sync-001",
              );
              resolveOldBind = resolve;
            }),
        );

        await triggerConfirmedPress(firstTab, "綁定帳號");

        await act(async () => {
          for (const cb of focusCallbacks) cb();
        });
        await flush();
        expect(visibleTexts(secondTab)).toContain("解除綁定");

        await triggerConfirmedPress(secondTab, "解除綁定");
        await flush();
        expect(mockState.accountsByDriver.get("driver-sync-001")).toBeNull();
        expect(visibleTexts(settingsBinding)).toContain("尚未綁定");
        expect(visibleTexts(presenceScreen)).toContain("尚未綁定");

        getPlatformPresence
          .mockRejectedValueOnce(new Error("transient network error 1"))
          .mockRejectedValueOnce(new Error("transient network error 2"));

        await act(async () => {
          resolveOldBind(
            makeRecord("driver-sync-001", "sandbox-driver-sync-001"),
          );
        });
        await flush();

        expect(mockState.accountsByDriver.get("driver-sync-001")).toBeNull();
        expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(false);
        expect(hasEnabledButton(presenceScreen, "解除綁定")).toBe(false);
        expect(hasDisabledButton(settingsBinding, "綁定帳號")).toBe(true);
        expect(hasDisabledButton(presenceScreen, "綁定帳號")).toBe(true);

        await act(async () => {
          vi.advanceTimersByTime(30_000);
        });
        await flush();

        expect(visibleTexts(settingsBinding)).toContain("尚未綁定");
        expect(visibleTexts(presenceScreen)).toContain("尚未綁定");
        expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(true);
        expect(hasEnabledButton(presenceScreen, "綁定帳號")).toBe(true);
      } finally {
        await act(async () => {
          settingsBinding.unmount();
          presenceScreen.unmount();
        });
      }
    }
  });

  it("ignores delayed failure from an older POST after a newer cross-tab POST has already settled", async () => {
    mockState.accountsByDriver.set("driver-sync-001", null);
    let settingsBinding!: Renderer;
    let presenceScreen!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      let rejectOldSettingsBind!: (err: unknown) => void;
      post.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectOldSettingsBind = reject;
          }),
      );

      await triggerConfirmedPress(settingsBinding, "綁定帳號");

      await triggerConfirmedPress(presenceScreen, "綁定帳號");
      await flush();

      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");

      await act(async () => {
        rejectOldSettingsBind(new Error("old bind timeout"));
      });
      await flush();

      expect(visibleTexts(settingsBinding).join("\n")).not.toContain(
        "綁定失敗",
      );
      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }
  });
});

describe("Round 10b Finding 2: uncertain POST transport failure & 409-with-GET-failure recovery", () => {
  function hasEnabledButton(screen: Renderer, label: string): boolean {
    return (
      screen.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          typeof node.props.onPress === "function" &&
          !node.props.disabled &&
          flattenChildren(node.props.children).includes(label),
      ).length > 0
    );
  }

  function hasDisabledButton(screen: Renderer, label: string): boolean {
    return (
      screen.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          Boolean(node.props.disabled) &&
          flattenChildren(node.props.children).includes(label),
      ).length > 0
    );
  }

  it("single-mounted PlatformBinding: bind timeout after backend write disables action, does not retry POST, and recovers via GET (both failed-first-GET and immediate-GET)", async () => {
    // Sub-case A: bind committed on backend, transport throws timeout, immediate recovery GET fails once, then 15s/30s retry GET succeeds.
    mockState.accountsByDriver.set("driver-sync-001", null);
    let settingsBinding!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    try {
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");
      post.mockImplementationOnce(async () => {
        mockState.bindCalls += 1;
        mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
        throw new Error("Request timeout");
      });
      getPlatformPresence.mockRejectedValueOnce(new Error("transient GET failure"));

      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await flush();

      expect(mockState.bindCalls).toBe(1);
      expect(mockState.accountsByDriver.get("driver-sync-001")).toBe("sandbox-driver-sync-001");
      expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(false);
      expect(hasDisabledButton(settingsBinding, "綁定帳號")).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await flush();

      expect(mockState.bindCalls).toBe(1);
      expect(visibleTexts(settingsBinding)).toContain("已綁定．離線");
      expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(true);
      expect(visibleTexts(settingsBinding).join("\n")).not.toContain("綁定失敗");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
      });
    }

    // Sub-case B: bind committed on backend, transport throws timeout, immediate recovery GET succeeds.
    mockState.accountsByDriver.set("driver-sync-001", null);
    mockState.bindCalls = 0;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    try {
      post.mockImplementationOnce(async () => {
        mockState.bindCalls += 1;
        mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
        throw new Error("Request timeout");
      });

      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await flush();

      expect(mockState.bindCalls).toBe(1);
      expect(visibleTexts(settingsBinding)).toContain("已綁定．離線");
      expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(true);
      expect(visibleTexts(settingsBinding).join("\n")).not.toContain("綁定失敗");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
      });
    }
  });

  it("bidirectional unbind timeout with both tabs mounted disables uncertain actions and recovers to not_bound within 30s without retrying POST", async () => {
    for (const initiator of ["settings", "presence"] as const) {
      mockState.unbindCalls = 0;
      mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
      let settingsBinding!: Renderer;
      let presenceScreen!: Renderer;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        const activeTab = initiator === "settings" ? settingsBinding : presenceScreen;
        post.mockImplementationOnce(async () => {
          mockState.unbindCalls += 1;
          mockState.accountsByDriver.set("driver-sync-001", null);
          throw new Error("Request timeout");
        });
        getPlatformPresence
          .mockRejectedValueOnce(new Error("transient GET failure 1"))
          .mockRejectedValueOnce(new Error("transient GET failure 2"));

        await triggerConfirmedPress(activeTab, "解除綁定");
        await flush();

        expect(mockState.unbindCalls).toBe(1);
        expect(mockState.accountsByDriver.get("driver-sync-001")).toBeNull();
        expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(false);
        expect(hasEnabledButton(presenceScreen, "解除綁定")).toBe(false);
        expect(hasDisabledButton(settingsBinding, "解除綁定")).toBe(true);
        expect(hasDisabledButton(presenceScreen, "解除綁定")).toBe(true);

        await act(async () => {
          vi.advanceTimersByTime(30_000);
        });
        await flush();

        expect(mockState.unbindCalls).toBe(1);
        expect(visibleTexts(settingsBinding)).toContain("尚未綁定");
        expect(visibleTexts(presenceScreen)).toContain("尚未綁定");
        expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(true);
        expect(hasEnabledButton(presenceScreen, "綁定帳號")).toBe(true);
        expect(visibleTexts(settingsBinding).join("\n")).not.toContain("解除綁定失敗");
        expect(visibleTexts(presenceScreen).join("\n")).not.toContain("解除綁定失敗");
      } finally {
        await act(async () => {
          settingsBinding.unmount();
          presenceScreen.unmount();
        });
      }
    }
  });

  it("409 conflict (NOT_BOUND and ALREADY_BOUND) + first recovery GET failure disables stale action and recovers via automatic retry", async () => {
    // 1) 409 PLATFORM_ACCOUNT_NOT_BOUND on unbind when first recovery GET fails
    mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
    let settingsBinding!: Renderer;
    let presenceScreen!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      mockState.accountsByDriver.set("driver-sync-001", null);
      getPlatformPresence
        .mockRejectedValueOnce(new Error("transient GET failure 1"))
        .mockRejectedValueOnce(new Error("transient GET failure 2"));

      await triggerConfirmedPress(settingsBinding, "解除綁定");
      await flush();

      expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(false);
      expect(hasDisabledButton(settingsBinding, "解除綁定")).toBe(true);
      expect(hasEnabledButton(presenceScreen, "解除綁定")).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await flush();

      expect(visibleTexts(settingsBinding)).toContain("尚未綁定");
      expect(visibleTexts(presenceScreen)).toContain("尚未綁定");
      expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(true);
      expect(hasEnabledButton(presenceScreen, "綁定帳號")).toBe(true);
      expect(visibleTexts(settingsBinding).join("\n")).not.toContain("解除綁定失敗");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }

    // 2) Reverse: 409 PLATFORM_ACCOUNT_ALREADY_BOUND on bind when first recovery GET fails
    mockState.accountsByDriver.set("driver-sync-001", null);
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
      getPlatformPresence
        .mockRejectedValueOnce(new Error("transient GET failure 1"))
        .mockRejectedValueOnce(new Error("transient GET failure 2"));

      await triggerConfirmedPress(settingsBinding, "綁定帳號");
      await flush();

      expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(false);
      expect(hasDisabledButton(settingsBinding, "綁定帳號")).toBe(true);
      expect(hasEnabledButton(presenceScreen, "綁定帳號")).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await flush();

      expect(visibleTexts(settingsBinding)).toContain("已綁定．離線");
      expect(visibleTexts(presenceScreen)).toContain("離線");
      expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(true);
      expect(hasEnabledButton(presenceScreen, "解除綁定")).toBe(true);
      expect(visibleTexts(settingsBinding).join("\n")).not.toContain("綁定失敗");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }
  });

  it("overlapping unbind race: presence unbind held -> settings unbind gets 409 held -> deliver presence success then settings 409 + 1 failed GET recovers to not_bound", async () => {
    mockState.accountsByDriver.set("driver-sync-001", "sandbox-driver-sync-001");
    let settingsBinding!: Renderer;
    let presenceScreen!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      let resolvePresenceUnbind!: (val: unknown) => void;
      let rejectSettings409!: (err: unknown) => void;
      post
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              mockState.unbindCalls += 1;
              mockState.accountsByDriver.set("driver-sync-001", null);
              resolvePresenceUnbind = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              mockState.unbindCalls += 1;
              rejectSettings409 = reject;
            }),
        );

      await openConfirmationPanel(presenceScreen, "解除綁定");
      await openConfirmationPanel(settingsBinding, "解除綁定");
      await act(async () => {
        (findButtonByText(presenceScreen, "確認解除綁定").props.onPress as () => void)();
        (findButtonByText(settingsBinding, "確認解除綁定").props.onPress as () => void)();
      });

      // Deliver presence unbind success first, then settings 409 + fail the follow-up GETs once.
      getPlatformPresence
        .mockRejectedValueOnce(new Error("transient GET failure 1"))
        .mockRejectedValueOnce(new Error("transient GET failure 2"));
      await act(async () => {
        resolvePresenceUnbind(makeRecord("driver-sync-001", null));
        rejectSettings409(
          makeConflictError(
            409,
            "PLATFORM_ACCOUNT_NOT_BOUND",
            "No forwarder_sandbox account is bound",
          ),
        );
      });
      await flush();

      expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(false);
      expect(hasEnabledButton(presenceScreen, "解除綁定")).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await flush();

      expect(mockState.unbindCalls).toBe(2);
      expect(visibleTexts(settingsBinding)).toContain("尚未綁定");
      expect(visibleTexts(presenceScreen)).toContain("尚未綁定");
      expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(true);
      expect(hasEnabledButton(presenceScreen, "綁定帳號")).toBe(true);
    } finally {
      await act(async () => {
        settingsBinding.unmount();
        presenceScreen.unmount();
      });
    }
  });

  it("definite 400/403 pre-write rejections surface error, keep buttons enabled, and do not mark sibling tab stale", async () => {
    for (const err of [
      makeConflictError(400, "PLATFORM_BINDING_UNSUPPORTED", "Unsupported platform"),
      makeConflictError(403, "FORBIDDEN", "Forbidden"),
    ]) {
      mockState.accountsByDriver.set("driver-sync-001", null);
      let settingsBinding!: Renderer;
      let presenceScreen!: Renderer;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        const getsBefore = getPlatformPresence.mock.calls.length;
        post.mockRejectedValueOnce(err);

        await triggerConfirmedPress(settingsBinding, "綁定帳號");
        await flush();

        expect(getPlatformPresence.mock.calls.length).toBe(getsBefore);
        expect(visibleTexts(settingsBinding).join("\n")).toContain("綁定失敗");
        expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(true);
        expect(hasEnabledButton(presenceScreen, "綁定帳號")).toBe(true);
      } finally {
        await act(async () => {
          settingsBinding.unmount();
          presenceScreen.unmount();
        });
      }
    }
  });

  it("isolates logout cache-clear and cross-driver views when a timeout or 409 occurs", async () => {
    // 1) Logout cache-clear isolation: Driver A's POST times out after cache-clear -> Driver B stays enabled & clean
    mockState.currentDriverId = "driver-A";
    mockState.accountsByDriver.set("driver-A", null);
    mockState.accountsByDriver.set("driver-B", null);
    let settingsBinding!: Renderer;
    await act(async () => {
      settingsBinding = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    try {
      let rejectDriverA!: (err: unknown) => void;
      post.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectDriverA = reject;
          }),
      );
      await triggerConfirmedPress(settingsBinding, "綁定帳號");

      mockState.currentDriverId = "driver-B";
      await act(async () => {
        for (const handler of cacheClearHandlers) {
          handler();
        }
      });
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();

      const getsBeforeLateReject = getPlatformPresence.mock.calls.length;
      await act(async () => {
        rejectDriverA(new Error("Request timeout"));
      });
      await flush();

      expect(getPlatformPresence.mock.calls.length).toBe(getsBeforeLateReject);
      expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(true);
      expect(visibleTexts(settingsBinding).join("\n")).not.toContain("綁定失敗");
    } finally {
      await act(async () => {
        settingsBinding.unmount();
      });
    }

    // 2) Cross-driver isolation: Driver A and Driver B mounted concurrently -> Driver A timeout + failed GET only disables Driver A
    mockState.currentDriverId = "driver-A";
    let screenA!: Renderer;
    await act(async () => {
      screenA = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    mockState.currentDriverId = "driver-B";
    let screenB!: Renderer;
    await act(async () => {
      screenB = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    try {
      mockState.currentDriverId = "driver-A";
      post.mockRejectedValueOnce(new Error("Request timeout"));
      getPlatformPresence.mockRejectedValueOnce(new Error("transient GET failure"));

      await triggerConfirmedPress(screenA, "綁定帳號");
      await flush();

      expect(hasEnabledButton(screenA, "綁定帳號")).toBe(false);
      expect(hasEnabledButton(screenB, "綁定帳號")).toBe(true);
      expect(visibleTexts(screenB).join("\n")).not.toContain("綁定失敗");
    } finally {
      await act(async () => {
        screenA.unmount();
        screenB.unmount();
      });
    }
  });
});

describe("Round 10c Findings 1 & 2: in-flight GET tracking on overlapping 4xx and bounded uncertain timeout recovery", () => {
  function hasEnabledButton(screen: Renderer, label: string): boolean {
    return (
      screen.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          typeof node.props.onPress === "function" &&
          !node.props.disabled &&
          flattenChildren(node.props.children).includes(label),
      ).length > 0
    );
  }

  function hasDisabledButton(screen: Renderer, label: string): boolean {
    return (
      screen.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          Boolean(node.props.disabled) &&
          flattenChildren(node.props.children).includes(label),
      ).length > 0
    );
  }

  function makeOnlinePresenceSummary(driverId: string, incidentHeld: boolean) {
    const rec = incidentHeld
      ? {
          ...makeRecord(driverId, `sandbox-${driverId}`),
          status: "offline",
          bindingState: "incident_hold",
          eligibility: "ineligible",
          canReceiveOrders: false,
        }
      : {
          ...makeRecord(driverId, `sandbox-${driverId}`),
          status: "online",
          bindingState: "bound_online",
          eligibility: "eligible",
          canReceiveOrders: true,
        };
    return {
      driverId,
      presences: [rec],
      bindablePlatforms: [rec],
      adapterStatuses: [
        {
          platformCode: "forwarder_sandbox",
          status: "healthy",
          blockingReason: null,
          lastSyncAt: null,
        },
      ],
      driverSuppression: { incidentHeld, onLeave: false },
      ownedDispatchBlock: null,
    };
  }

  it("Finding 1 (P1): overlapping 15s polling GET + 403/400 POST from either tab does not freeze PlatformPresenceScreen polling, surfaces incident_hold, and lifts cleanly", async () => {
    for (const status of [403, 400] as const) {
      for (const initiator of ["presence", "settings"] as const) {
        mockState.currentDriverId = "driver-sync-001";
        let incidentHeld = false;
        let heldPollingGet: ((value: unknown) => void) | null = null;
        let holdNextGet = false;

        getPlatformPresence.mockReset().mockImplementation(() => {
          mockState.getCalls += 1;
          const snapshot = makeOnlinePresenceSummary(
            mockState.currentDriverId,
            incidentHeld,
          );
          if (holdNextGet) {
            holdNextGet = false;
            return new Promise((resolve) => {
              heldPollingGet = () => resolve(snapshot);
            });
          }
          return Promise.resolve(snapshot);
        });

        let settingsBinding!: Renderer;
        let presenceScreen!: Renderer;
        await act(async () => {
          settingsBinding = create(<PlatformBinding />) as Renderer;
          presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
        });
        await flush();

        try {
          expect(visibleTexts(presenceScreen)).toContain(
            "1 個平台 · 1 可接單 · 0 需處理",
          );
          expect(visibleTexts(presenceScreen)).toContain("可以接單");

          // Delay the 15s polling GET so it overlaps with an explicit 4xx POST.
          holdNextGet = true;
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
          expect(heldPollingGet).not.toBeNull();

          const rejection =
            status === 403
              ? makeConflictError(403, "FORBIDDEN", "Forbidden")
              : makeConflictError(
                  400,
                  "PLATFORM_BINDING_UNSUPPORTED",
                  "Unsupported platform",
                );
          post.mockRejectedValueOnce(rejection);

          const activeTab =
            initiator === "presence" ? presenceScreen : settingsBinding;
          await triggerConfirmedPress(activeTab, "解除綁定");
          await flush();

          // Release delayed GET (still bound_online), then activate incident hold on backend.
          await act(async () => {
            heldPollingGet?.(null);
          });
          await flush();
          incidentHeld = true;

          const getsBefore = getPlatformPresence.mock.calls.length;
          for (let i = 0; i < 4; i += 1) {
            await act(async () => {
              vi.advanceTimersByTime(15_000);
            });
            await flush();
          }

          expect(getPlatformPresence.mock.calls.length - getsBefore).toBe(4);
          const presenceText = visibleTexts(presenceScreen);
          expect(presenceText).toContain("事故暫停中");
          expect(presenceText).toContain("1 個平台 · 0 可接單 · 1 需處理");
          expect(presenceText).toContain("暫停接單");
          expect(presenceText).not.toContain("1 個平台 · 1 可接單 · 0 需處理");
          expect(presenceText).not.toContain("可以接單");
          expect(visibleTexts(activeTab).join("\n")).toContain("解除綁定失敗");
          expect(hasEnabledButton(activeTab, "解除綁定")).toBe(true);

          // Lift incident hold -> next 15s poll restores ready state.
          incidentHeld = false;
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
          expect(visibleTexts(presenceScreen)).toContain(
            "1 個平台 · 1 可接單 · 0 需處理",
          );
          expect(visibleTexts(presenceScreen)).toContain("可以接單");
        } finally {
          await act(async () => {
            settingsBinding.unmount();
            presenceScreen.unmount();
          });
        }
      }
    }

    // Non-overlapping control: 15s GET settles before 403 -> 4 polls in 60s and shows incident_hold.
    let incidentHeld = false;
    getPlatformPresence.mockReset().mockImplementation(async () => {
      return makeOnlinePresenceSummary("driver-sync-001", incidentHeld);
    });
    let presenceControl!: Renderer;
    await act(async () => {
      presenceControl = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();
    try {
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flush();
      post.mockRejectedValueOnce(makeConflictError(403, "FORBIDDEN", "Forbidden"));
      await triggerConfirmedPress(presenceControl, "解除綁定");
      await flush();
      incidentHeld = true;
      const getsBefore = getPlatformPresence.mock.calls.length;
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(15_000);
        });
        await flush();
      }
      expect(getPlatformPresence.mock.calls.length - getsBefore).toBe(4);
      expect(visibleTexts(presenceControl)).toContain("事故暫停中");
    } finally {
      await act(async () => {
        presenceControl.unmount();
      });
    }
  });

  it("Finding 1 (P1) isolation: invalidated older GET neither overwrites newer state nor sticks polling, and logout clears active GET", async () => {
    let incidentHeld = false;
    let resolveStaleGet!: (val: unknown) => void;
    getPlatformPresence
      .mockResolvedValueOnce(makeOnlinePresenceSummary("driver-sync-001", false))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleGet = resolve;
          }),
      )
      .mockImplementation(async () =>
        makeOnlinePresenceSummary(mockState.currentDriverId, incidentHeld),
      );

    let presenceScreen!: Renderer;
    await act(async () => {
      presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      // Trigger polling GET #1 (held returning old bound_online), then newer focus GET #2 with incident_hold.
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      incidentHeld = true;
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();
      expect(visibleTexts(presenceScreen)).toContain("事故暫停中");

      // Release stale GET #1 (bound_online) -> must NOT overwrite incident_hold or wedge future polling.
      await act(async () => {
        resolveStaleGet(makeOnlinePresenceSummary("driver-sync-001", false));
      });
      await flush();
      expect(visibleTexts(presenceScreen)).toContain("事故暫停中");
      expect(visibleTexts(presenceScreen)).not.toContain("可以接單");

      // Logout / cache clear during an overlapping GET + 403 -> Driver B polls cleanly.
      let resolveDriverAGet!: (val: unknown) => void;
      getPlatformPresence.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDriverAGet = resolve;
          }),
      );
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      post.mockRejectedValueOnce(makeConflictError(403, "FORBIDDEN", "Forbidden"));
      await triggerConfirmedPress(presenceScreen, "解除綁定");
      mockState.currentDriverId = "driver-sync-002";
      incidentHeld = false;
      await act(async () => {
        for (const handler of cacheClearHandlers) handler();
      });
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();
      await act(async () => {
        resolveDriverAGet(makeOnlinePresenceSummary("driver-sync-001", true));
      });
      await flush();

      const getsBeforeB = getPlatformPresence.mock.calls.length;
      incidentHeld = true;
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flush();
      expect(getPlatformPresence.mock.calls.length).toBeGreaterThan(getsBeforeB);
      expect(visibleTexts(presenceScreen)).toContain("事故暫停中");
    } finally {
      await act(async () => {
        presenceScreen.unmount();
      });
    }
  });

  function setupRealClientFetch(initialBound: boolean, initialDriverId = "driver-sync-001") {
    const state = {
      driverId: initialDriverId,
      bound: initialBound,
      getCalls: 0,
      postCalls: 0,
      omitDriverIdOnNextGet: false,
      deferNextGet: false,
      releaseDeferredGet: null as (() => void) | null,
      deferredGetPromise: null as Promise<void> | null,
      releaseServerWrite: null as (() => void) | null,
      serverWritePromise: null as Promise<void> | null,
      forcePostResponse: null as { status: number; body: unknown } | null,
      rejectServerWrite: false,
    };

    const fetchMock = vi.fn((input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.includes("/api/platform-presence")) {
        state.getCalls += 1;
        const driverId = state.driverId;
        const accountId = state.bound ? `sandbox-${driverId}` : null;
        const omitDriverId = state.omitDriverIdOnNextGet;
        state.omitDriverIdOnNextGet = false;
        const buildPayload = () => {
          const base = makeSummary(driverId, accountId);
          if (!omitDriverId) {
            return { ok: true, data: base };
          }
          const stripDriverId = (rec: ReturnType<typeof makeRecord>) => {
            const copy: Record<string, unknown> = { ...rec };
            delete copy.driverId;
            return copy;
          };
          return {
            ok: true,
            data: {
              presences: base.presences.map(stripDriverId),
              bindablePlatforms: base.bindablePlatforms.map(stripDriverId),
              adapterStatuses: base.adapterStatuses,
            },
          };
        };

        if (state.deferNextGet) {
          state.deferNextGet = false;
          let releaseGet!: () => void;
          state.deferredGetPromise = new Promise<void>((resolve) => {
            releaseGet = resolve;
          });
          state.releaseDeferredGet = releaseGet;
          return state.deferredGetPromise.then(() => ({
            ok: true,
            status: 200,
            json: async () => buildPayload(),
          }));
        }

        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => buildPayload(),
        });
      }

      if (
        method === "POST" &&
        (url.endsWith("/api/platform-presence/bind") ||
          url.endsWith("/api/platform-presence/unbind"))
      ) {
        state.postCalls += 1;
        if (state.forcePostResponse) {
          const forced = state.forcePostResponse;
          return Promise.resolve({
            ok: false,
            status: forced.status,
            text: async () => JSON.stringify(forced.body),
          });
        }
        const isBind = url.endsWith("/api/platform-presence/bind");
        let release!: () => void;
        state.serverWritePromise = new Promise<void>((resolve) => {
          release = () => {
            if (!state.rejectServerWrite) {
              state.bound = isBind;
            }
            resolve();
          };
        });
        state.releaseServerWrite = release;

        return new Promise((resolve, reject) => {
          const onAbort = () => {
            const abortErr = new Error("The operation was aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
          void state.serverWritePromise!.then(() => {
            if (init?.signal?.aborted) return;
            init?.signal?.removeEventListener("abort", onAbort);
            const nextAccountId = state.bound
              ? `sandbox-${state.driverId}`
              : null;
            resolve({
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                data: makeRecord(state.driverId, nextAccountId),
              }),
            });
          });
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    vi.stubGlobal("fetch", fetchMock);
    mockState.customClient = createDriverClient(
      "https://driver.test",
      initialDriverId,
    );
    return state;
  }

  it("Finding 2 (P2) single-mounted PlatformBinding: real createDriverClient 30s abort + early old GET + late write recovers in both bind and unbind directions and stops polling", async () => {
    for (const direction of ["bind", "unbind"] as const) {
      const state = setupRealClientFetch(direction === "unbind");
      let settingsBinding!: Renderer;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
      });
      await flush();

      try {
        const initialButton = direction === "bind" ? "綁定帳號" : "解除綁定";
        const expectedButton = direction === "bind" ? "解除綁定" : "綁定帳號";
        const expectedStatus =
          direction === "bind" ? "已綁定．離線" : "尚未綁定";
        const failurePrefix =
          direction === "bind" ? "綁定失敗" : "解除綁定失敗";

        expect(hasEnabledButton(settingsBinding, initialButton)).toBe(true);

        await triggerConfirmedPress(settingsBinding, initialButton);

        // Client aborts at 30_000ms; immediate GET returns OLD state before server write settles.
        await act(async () => {
          vi.advanceTimersByTime(30_001);
        });
        await flush();

        expect(state.postCalls).toBe(1);
        expect(state.getCalls).toBe(2);
        expect(hasEnabledButton(settingsBinding, initialButton)).toBe(false);
        expect(hasDisabledButton(settingsBinding, initialButton)).toBe(true);

        // Now server write completes asynchronously after the first recovery GET.
        state.releaseServerWrite?.();
        await state.serverWritePromise;

        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }

        expect(state.postCalls).toBe(1);
        expect(visibleTexts(settingsBinding)).toContain(expectedStatus);
        expect(hasEnabledButton(settingsBinding, expectedButton)).toBe(true);
        expect(visibleTexts(settingsBinding).join("\n")).not.toContain(
          failurePrefix,
        );

        // Once settled, bounded re-check stops polling.
        const getsWhenSettled = state.getCalls;
        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }
        expect(state.getCalls).toBe(getsWhenSettled);
      } finally {
        await act(async () => {
          settingsBinding.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }
  });

  it("Finding 2 (P2) dual-mounted PlatformBinding + PlatformPresenceScreen: both initiators and both bind/unbind directions recover after early old GET + late write and clear failure banner", async () => {
    for (const initiator of ["settings", "presence"] as const) {
      for (const direction of ["bind", "unbind"] as const) {
        const state = setupRealClientFetch(direction === "unbind");
        let settingsBinding!: Renderer;
        let presenceScreen!: Renderer;
        await act(async () => {
          settingsBinding = create(<PlatformBinding />) as Renderer;
          presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
        });
        await flush();

        try {
          const initialButton = direction === "bind" ? "綁定帳號" : "解除綁定";
          const expectedButton =
            direction === "bind" ? "解除綁定" : "綁定帳號";
          const expectedSettingsStatus =
            direction === "bind" ? "已綁定．離線" : "尚未綁定";
          const expectedPresenceStatus =
            direction === "bind" ? "離線" : "尚未綁定";
          const failurePrefix =
            direction === "bind" ? "綁定失敗" : "解除綁定失敗";
          const activeTab =
            initiator === "settings" ? settingsBinding : presenceScreen;

          await triggerConfirmedPress(activeTab, initialButton);

          await act(async () => {
            vi.advanceTimersByTime(30_001);
          });
          await flush();

          expect(state.postCalls).toBe(1);
          expect(hasEnabledButton(settingsBinding, initialButton)).toBe(false);
          expect(hasEnabledButton(presenceScreen, initialButton)).toBe(false);

          state.releaseServerWrite?.();
          await state.serverWritePromise;

          for (let i = 0; i < 4; i += 1) {
            await act(async () => {
              vi.advanceTimersByTime(15_000);
            });
            await flush();
          }

          expect(state.postCalls).toBe(1);
          expect(visibleTexts(settingsBinding)).toContain(expectedSettingsStatus);
          expect(visibleTexts(presenceScreen)).toContain(expectedPresenceStatus);
          expect(hasEnabledButton(settingsBinding, expectedButton)).toBe(true);
          expect(hasEnabledButton(presenceScreen, expectedButton)).toBe(true);
          expect(visibleTexts(settingsBinding).join("\n")).not.toContain(
            failurePrefix,
          );
          expect(visibleTexts(presenceScreen).join("\n")).not.toContain(
            failurePrefix,
          );
        } finally {
          await act(async () => {
            settingsBinding.unmount();
            presenceScreen.unmount();
          });
          vi.unstubAllGlobals();
          mockState.customClient = null;
        }
      }
    }
  });

  it("Finding 2 (P2) bounded termination & definite rejection & logout isolation with real createDriverClient", async () => {
    // 1) Server write never commits -> single PlatformBinding re-enables original button after bounded window and stops polling.
    for (const direction of ["bind", "unbind"] as const) {
      const state = setupRealClientFetch(direction === "unbind");
      state.rejectServerWrite = true;
      let settingsBinding!: Renderer;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
      });
      await flush();

      try {
        const initialButton = direction === "bind" ? "綁定帳號" : "解除綁定";
        const failurePrefix =
          direction === "bind" ? "綁定失敗" : "解除綁定失敗";

        await triggerConfirmedPress(settingsBinding, initialButton);
        await act(async () => {
          vi.advanceTimersByTime(30_001);
        });
        await flush();

        expect(hasEnabledButton(settingsBinding, initialButton)).toBe(false);

        state.releaseServerWrite?.();
        await state.serverWritePromise;

        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }

        expect(state.postCalls).toBe(1);
        expect(hasEnabledButton(settingsBinding, initialButton)).toBe(true);
        expect(visibleTexts(settingsBinding).join("\n")).toContain(failurePrefix);

        const getsAfterBound = state.getCalls;
        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }
        expect(state.getCalls).toBe(getsAfterBound);
      } finally {
        await act(async () => {
          settingsBinding.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }

    // 2) Real ApiClientError 400/403 keeps button enabled immediately with 0 extra GETs.
    {
      const state = setupRealClientFetch(false);
      state.forcePostResponse = {
        status: 403,
        body: { error: { code: "FORBIDDEN", message: "Forbidden" } },
      };
      let settingsBinding!: Renderer;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
      });
      await flush();

      try {
        const getsBefore = state.getCalls;
        await triggerConfirmedPress(settingsBinding, "綁定帳號");
        await flush();

        expect(state.postCalls).toBe(1);
        expect(state.getCalls).toBe(getsBefore);
        expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(true);
        expect(visibleTexts(settingsBinding).join("\n")).toContain("綁定失敗");
      } finally {
        await act(async () => {
          settingsBinding.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }

    // 3) Logout cache clear during bounded re-check cancels polling and leaves Driver B clean.
    {
      const state = setupRealClientFetch(false);
      let settingsBinding!: Renderer;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
      });
      await flush();

      try {
        await triggerConfirmedPress(settingsBinding, "綁定帳號");
        await act(async () => {
          vi.advanceTimersByTime(30_001);
        });
        await flush();
        expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(false);

        await act(async () => {
          for (const handler of cacheClearHandlers) handler();
        });
        await act(async () => {
          for (const cb of focusCallbacks) cb();
        });
        await flush();

        const getsAfterLogout = state.getCalls;
        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }
        expect(state.getCalls).toBe(getsAfterLogout);
        expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(true);
        expect(visibleTexts(settingsBinding).join("\n")).not.toContain("綁定失敗");
      } finally {
        await act(async () => {
          settingsBinding.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }
  });

  it("Round 10d Finding 1 Scenario A: PlatformBinding mounted at t=29s with delayed initial GET disables stale button after 30s abort and converges after late write in both directions", async () => {
    for (const direction of ["bind", "unbind"] as const) {
      const state = setupRealClientFetch(direction === "unbind");
      let presenceScreen!: Renderer;
      let settingsBinding: Renderer | null = null;
      await act(async () => {
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        const initialButton = direction === "bind" ? "綁定帳號" : "解除綁定";
        const expectedButton = direction === "bind" ? "解除綁定" : "綁定帳號";
        const expectedSettingsStatus =
          direction === "bind" ? "已綁定．離線" : "尚未綁定";
        const expectedPresenceStatus =
          direction === "bind" ? "離線" : "尚未綁定";
        const failurePrefix =
          direction === "bind" ? "綁定失敗" : "解除綁定失敗";

        await triggerConfirmedPress(presenceScreen, initialButton);

        // At t=29s mount PlatformBinding with a delayed initial GET (driverId unknown at t=30_001ms).
        await act(async () => {
          vi.advanceTimersByTime(29_000);
        });
        state.deferNextGet = true;
        await act(async () => {
          settingsBinding = create(<PlatformBinding />) as Renderer;
        });
        await flush();

        // At t=30_001ms POST aborts; presence recovery GET & settings invalidated re-fetch return OLD pre-write state.
        await act(async () => {
          vi.advanceTimersByTime(1_001);
        });
        await flush();

        // Now release the old delayed initial GET from t=29s.
        state.releaseDeferredGet?.();
        await state.deferredGetPromise;
        await flush();

        expect(state.postCalls).toBe(1);
        expect(hasEnabledButton(presenceScreen, initialButton)).toBe(false);
        expect(hasEnabledButton(settingsBinding!, initialButton)).toBe(false);
        expect(hasDisabledButton(settingsBinding!, initialButton)).toBe(true);

        // At t=31_001ms backend write settles asynchronously.
        await act(async () => {
          vi.advanceTimersByTime(1_000);
        });
        state.releaseServerWrite?.();
        await state.serverWritePromise;
        await flush();

        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }

        expect(state.postCalls).toBe(1);
        expect(visibleTexts(settingsBinding!)).toContain(expectedSettingsStatus);
        expect(visibleTexts(presenceScreen)).toContain(expectedPresenceStatus);
        expect(hasEnabledButton(settingsBinding!, expectedButton)).toBe(true);
        expect(hasEnabledButton(presenceScreen, expectedButton)).toBe(true);
        expect(visibleTexts(settingsBinding!).join("\n")).not.toContain(
          failurePrefix,
        );
        expect(visibleTexts(presenceScreen).join("\n")).not.toContain(
          failurePrefix,
        );

        // Once settled, PlatformBinding stops extra polling (only presenceScreen's 4 x 15s polls occur).
        const getsAtSettle = state.getCalls;
        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }
        expect(state.getCalls - getsAtSettle).toBe(4);
      } finally {
        await act(async () => {
          settingsBinding?.unmount();
          presenceScreen.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }
  });

  it("Round 10d Finding 1 Scenario B: PlatformBinding mounted AFTER 30s abort and presence recovery GET adopts uncertain state, disables stale button, and converges after late write in both directions", async () => {
    for (const direction of ["bind", "unbind"] as const) {
      const state = setupRealClientFetch(direction === "unbind");
      let presenceScreen!: Renderer;
      let settingsBinding: Renderer | null = null;
      await act(async () => {
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        const initialButton = direction === "bind" ? "綁定帳號" : "解除綁定";
        const expectedButton = direction === "bind" ? "解除綁定" : "綁定帳號";
        const expectedSettingsStatus =
          direction === "bind" ? "已綁定．離線" : "尚未綁定";
        const expectedPresenceStatus =
          direction === "bind" ? "離線" : "尚未綁定";
        const failurePrefix =
          direction === "bind" ? "綁定失敗" : "解除綁定失敗";

        await triggerConfirmedPress(presenceScreen, initialButton);

        await act(async () => {
          vi.advanceTimersByTime(30_001);
        });
        await flush();

        expect(state.postCalls).toBe(1);
        expect(hasEnabledButton(presenceScreen, initialButton)).toBe(false);

        // Mount PlatformBinding for the FIRST time AFTER abort & presence recovery GET.
        await act(async () => {
          settingsBinding = create(<PlatformBinding />) as Renderer;
        });
        await flush();

        expect(hasEnabledButton(settingsBinding!, initialButton)).toBe(false);
        expect(hasDisabledButton(settingsBinding!, initialButton)).toBe(true);

        // Advance to t=31_001ms and release backend write.
        await act(async () => {
          vi.advanceTimersByTime(1_000);
        });
        state.releaseServerWrite?.();
        await state.serverWritePromise;
        await flush();

        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }

        expect(state.postCalls).toBe(1);
        expect(visibleTexts(settingsBinding!)).toContain(expectedSettingsStatus);
        expect(visibleTexts(presenceScreen)).toContain(expectedPresenceStatus);
        expect(hasEnabledButton(settingsBinding!, expectedButton)).toBe(true);
        expect(hasEnabledButton(presenceScreen, expectedButton)).toBe(true);
        expect(visibleTexts(settingsBinding!).join("\n")).not.toContain(
          failurePrefix,
        );
        expect(visibleTexts(presenceScreen).join("\n")).not.toContain(
          failurePrefix,
        );
      } finally {
        await act(async () => {
          settingsBinding?.unmount();
          presenceScreen.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }
  });

  it("Round 10d Finding 1: uncommitted timeout recovers for late-mounted PlatformBinding, late-mounted PlatformPresenceScreen works symmetrically, and unknown-driver/other-driver/logout are isolated", async () => {
    // 1) Late-mounted PlatformBinding when backend write never commits -> recovers original button after bounded window.
    {
      const state = setupRealClientFetch(false);
      state.rejectServerWrite = true;
      let presenceScreen!: Renderer;
      let settingsBinding: Renderer | null = null;
      await act(async () => {
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        await triggerConfirmedPress(presenceScreen, "綁定帳號");
        await act(async () => {
          vi.advanceTimersByTime(30_001);
        });
        await flush();

        await act(async () => {
          settingsBinding = create(<PlatformBinding />) as Renderer;
        });
        await flush();
        expect(hasEnabledButton(settingsBinding!, "綁定帳號")).toBe(false);

        await act(async () => {
          vi.advanceTimersByTime(1_000);
        });
        state.releaseServerWrite?.();
        await state.serverWritePromise;
        await flush();

        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }

        expect(state.postCalls).toBe(1);
        expect(hasEnabledButton(settingsBinding!, "綁定帳號")).toBe(true);
        expect(hasEnabledButton(presenceScreen, "綁定帳號")).toBe(true);
        expect(visibleTexts(presenceScreen).join("\n")).toContain("綁定失敗");
      } finally {
        await act(async () => {
          settingsBinding?.unmount();
          presenceScreen.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }

    // 2) Symmetric: PlatformBinding aborts -> late-mounted PlatformPresenceScreen adopts uncertain state and converges.
    {
      const state = setupRealClientFetch(false);
      let settingsBinding!: Renderer;
      let presenceScreen: Renderer | null = null;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
      });
      await flush();

      try {
        await triggerConfirmedPress(settingsBinding, "綁定帳號");
        await act(async () => {
          vi.advanceTimersByTime(30_001);
        });
        await flush();

        await act(async () => {
          presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
        });
        await flush();
        expect(hasEnabledButton(presenceScreen!, "綁定帳號")).toBe(false);

        state.releaseServerWrite?.();
        await state.serverWritePromise;
        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }
        expect(hasEnabledButton(presenceScreen!, "解除綁定")).toBe(true);
        expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(true);
      } finally {
        await act(async () => {
          presenceScreen?.unmount();
          settingsBinding.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }

    // 3) Driver isolation, unknown-driver isolation, and logout cache-clear isolation.
    {
      const state = setupRealClientFetch(false, "driver-A");
      let presenceScreen!: Renderer;
      let settingsDriverB: Renderer | null = null;
      let settingsUnknown: Renderer | null = null;
      let settingsDriverAAfterLogout: Renderer | null = null;
      await act(async () => {
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        await triggerConfirmedPress(presenceScreen, "綁定帳號");
        await act(async () => {
          vi.advanceTimersByTime(30_001);
        });
        await flush();

        // Unknown driver (no driverId in GET) must NOT adopt Driver A's uncertain state.
        state.omitDriverIdOnNextGet = true;
        await act(async () => {
          settingsUnknown = create(<PlatformBinding />) as Renderer;
        });
        await flush();
        expect(hasEnabledButton(settingsUnknown!, "綁定帳號")).toBe(true);
        await act(async () => {
          settingsUnknown?.unmount();
          settingsUnknown = null;
        });

        // Different driver (driver-B) must NOT adopt Driver A's uncertain state.
        state.driverId = "driver-B";
        mockState.customClient = createDriverClient("https://driver.test", "driver-B");
        await act(async () => {
          settingsDriverB = create(<PlatformBinding />) as Renderer;
        });
        await flush();
        expect(hasEnabledButton(settingsDriverB!, "綁定帳號")).toBe(true);
        await act(async () => {
          settingsDriverB?.unmount();
          settingsDriverB = null;
        });

        // Logout clears persisted bus uncertain state; switching back to driver-A starts clean.
        await act(async () => {
          for (const handler of cacheClearHandlers) handler();
        });
        state.driverId = "driver-A";
        mockState.customClient = createDriverClient("https://driver.test", "driver-A");
        await act(async () => {
          settingsDriverAAfterLogout = create(<PlatformBinding />) as Renderer;
        });
        await flush();
        expect(hasEnabledButton(settingsDriverAAfterLogout!, "綁定帳號")).toBe(true);
      } finally {
        await act(async () => {
          settingsUnknown?.unmount();
          settingsDriverB?.unmount();
          settingsDriverAAfterLogout?.unmount();
          presenceScreen.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }
  });
});

describe("Round 10e: PlatformBinding focus-GET overlap with definite 4xx POST rejections", () => {
  type ServerBindingState =
    | "bound_online"
    | "bound_offline"
    | "incident_hold"
    | "not_bound";

  function hasEnabledButton(screen: Renderer, label: string): boolean {
    return (
      screen.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          typeof node.props.onPress === "function" &&
          !node.props.disabled &&
          flattenChildren(node.props.children).includes(label),
      ).length > 0
    );
  }

  function hasDisabledButton(screen: Renderer, label: string): boolean {
    return (
      screen.root.findAll(
        (node) =>
          (node.type === "TouchableOpacity" || node.type === "Pressable") &&
          Boolean(node.props.disabled) &&
          flattenChildren(node.props.children).includes(label),
      ).length > 0
    );
  }

  function makeControllerSummary(
    driverId: string,
    bindingState: ServerBindingState,
  ) {
    const isBound = bindingState !== "not_bound";
    const isOnline = bindingState === "bound_online";
    const isIncidentHold = bindingState === "incident_hold";
    const rec = {
      ...makeRecord(driverId, isBound ? `sandbox-${driverId}` : null),
      status: isOnline ? "online" : "offline",
      bindingState,
      eligibility: isOnline || bindingState === "bound_offline"
        ? "eligible"
        : isIncidentHold
          ? "ineligible"
          : "pending",
      canReceiveOrders: isOnline,
    };
    return {
      driverId,
      presences: isBound ? [rec] : [],
      bindablePlatforms: [rec],
      adapterStatuses: [
        {
          platformCode: "forwarder_sandbox",
          status: "healthy",
          blockingReason: null,
          lastSyncAt: null,
        },
      ],
      driverSuppression: { incidentHeld: isIncidentHold, onLeave: false },
      ownedDispatchBlock: null,
    };
  }

  function setupRound10eFetch(
    initialState: ServerBindingState,
    initialDriverId = "driver-sync-001",
  ) {
    const state = {
      driverId: initialDriverId,
      bindingState: initialState,
      getCalls: 0,
      postCalls: 0,
      holdNextGet: false,
      releaseHeldGet: null as (() => void) | null,
      heldGetPromise: null as Promise<void> | null,
      failGetsWith503: false,
      forcePostError: null as {
        status: number;
        code: string;
        message: string;
      } | null,
      holdNextPostError: null as {
        status: number;
        code: string;
        message: string;
      } | null,
      releaseHeldPostError: null as (() => void) | null,
      heldPostPromise: null as Promise<void> | null,
      holdTimeoutPost: false,
      releaseServerWrite: null as (() => void) | null,
      serverWritePromise: null as Promise<void> | null,
    };

    const fetchMock = vi.fn((input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.includes("/api/platform-presence")) {
        state.getCalls += 1;
        if (state.failGetsWith503) {
          return Promise.resolve({
            ok: false,
            status: 503,
            text: async () =>
              JSON.stringify({
                error: {
                  code: "SERVICE_UNAVAILABLE",
                  message: "Service unavailable",
                  retryable: true,
                  traceId: "trace-503",
                },
              }),
          });
        }

        const snapshot = makeControllerSummary(
          state.driverId,
          state.bindingState,
        );
        const envelope = { ok: true, data: snapshot };

        if (state.holdNextGet) {
          state.holdNextGet = false;
          let release!: () => void;
          state.heldGetPromise = new Promise<void>((resolve) => {
            release = resolve;
          });
          state.releaseHeldGet = release;
          return state.heldGetPromise.then(() => ({
            ok: true,
            status: 200,
            json: async () => envelope,
          }));
        }

        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => envelope,
        });
      }

      if (
        method === "POST" &&
        (url.endsWith("/api/platform-presence/bind") ||
          url.endsWith("/api/platform-presence/unbind"))
      ) {
        state.postCalls += 1;
        const isBind = url.endsWith("/api/platform-presence/bind");

        if (state.holdNextPostError) {
          const errSpec = state.holdNextPostError;
          state.holdNextPostError = null;
          let release!: () => void;
          state.heldPostPromise = new Promise<void>((resolve) => {
            release = resolve;
          });
          state.releaseHeldPostError = release;
          return state.heldPostPromise.then(() => ({
            ok: false,
            status: errSpec.status,
            text: async () =>
              JSON.stringify({
                error: {
                  code: errSpec.code,
                  message: errSpec.message,
                  retryable: errSpec.status === 429,
                  traceId: `trace-${errSpec.status}`,
                },
              }),
          }));
        }

        if (state.forcePostError) {
          const errSpec = state.forcePostError;
          state.forcePostError = null;
          return Promise.resolve({
            ok: false,
            status: errSpec.status,
            text: async () =>
              JSON.stringify({
                error: {
                  code: errSpec.code,
                  message: errSpec.message,
                  retryable: errSpec.status === 429,
                  traceId: `trace-${errSpec.status}`,
                },
              }),
          });
        }

        if (state.holdTimeoutPost) {
          state.holdTimeoutPost = false;
          let release!: () => void;
          state.serverWritePromise = new Promise<void>((resolve) => {
            release = () => {
              state.bindingState = isBind ? "bound_offline" : "not_bound";
              resolve();
            };
          });
          state.releaseServerWrite = release;

          return new Promise((resolve, reject) => {
            const onAbort = () => {
              const abortErr = new Error("The operation was aborted");
              abortErr.name = "AbortError";
              reject(abortErr);
            };
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
            void state.serverWritePromise!.then(() => {
              if (init?.signal?.aborted) return;
              init?.signal?.removeEventListener("abort", onAbort);
              const nextState: ServerBindingState = isBind
                ? "bound_offline"
                : "not_bound";
              resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  data: makeControllerSummary(state.driverId, nextState)
                    .bindablePlatforms[0],
                }),
              });
            });
          });
        }

        state.bindingState = isBind ? "bound_offline" : "not_bound";
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: makeControllerSummary(state.driverId, state.bindingState)
              .bindablePlatforms[0],
          }),
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    vi.stubGlobal("fetch", fetchMock);
    mockState.customClient = createDriverClient(
      "https://driver.test",
      initialDriverId,
    );
    return state;
  }

  const rejectionCases = [
    { status: 400, code: "PLATFORM_BINDING_UNSUPPORTED", message: "Unsupported platform" },
    { status: 403, code: "FORBIDDEN", message: "Forbidden" },
    { status: 429, code: "TOO_MANY_REQUESTS", message: "Too many requests" },
  ] as const;

  const transitionCases = [
    {
      name: "bound_online -> incident_hold",
      initialState: "bound_online" as const,
      nextState: "incident_hold" as const,
      initialLabel: "可接單",
      buttonToTap: "解除綁定",
      failurePrefix: "解除綁定失敗",
      expectedLabel: "事故暫停中",
      forbiddenLabel: "可接單",
      expectedButton: "解除綁定",
      forbiddenButton: "綁定帳號",
    },
    {
      name: "bound_online -> not_bound",
      initialState: "bound_online" as const,
      nextState: "not_bound" as const,
      initialLabel: "可接單",
      buttonToTap: "解除綁定",
      failurePrefix: "解除綁定失敗",
      expectedLabel: "尚未綁定",
      forbiddenLabel: "可接單",
      expectedButton: "綁定帳號",
      forbiddenButton: "解除綁定",
    },
    {
      name: "incident_hold -> bound_online",
      initialState: "incident_hold" as const,
      nextState: "bound_online" as const,
      initialLabel: "事故暫停中",
      buttonToTap: "解除綁定",
      failurePrefix: "解除綁定失敗",
      expectedLabel: "可接單",
      forbiddenLabel: "事故暫停中",
      expectedButton: "解除綁定",
      forbiddenButton: "綁定帳號",
    },
  ] as const;

  it("single-mounted PlatformBinding: 400/403/429 x 3 transitions overlapping held focus GET recovers latest backend state without polling (9/9 overlap + 9/9 non-overlap control)", async () => {
    for (const rejection of rejectionCases) {
      for (const transition of transitionCases) {
        // 1) Overlapping: held focus GET (already fetched nextState) + POST 4xx -> release held GET -> advance 4 x 15s.
        {
          const state = setupRound10eFetch(transition.initialState);
          let settingsBinding!: Renderer;
          await act(async () => {
            settingsBinding = create(<PlatformBinding />) as Renderer;
          });
          await flush();

          try {
            expect(visibleTexts(settingsBinding)).toContain(transition.initialLabel);
            expect(hasEnabledButton(settingsBinding, transition.buttonToTap)).toBe(true);

            // Backend transitions to nextState; Settings focuses and holds the GET response.
            state.bindingState = transition.nextState;
            state.holdNextGet = true;
            await act(async () => {
              for (const cb of focusCallbacks) cb();
            });
            await flush();
            expect(state.releaseHeldGet).not.toBeNull();

            // Tap 解除綁定 while focus GET is in flight -> POST rejects with definite 4xx.
            state.forcePostError = { ...rejection };
            await triggerConfirmedPress(settingsBinding, transition.buttonToTap);
            await flush();

            // Deliver the held focus GET, then advance 4 x 15s.
            state.releaseHeldGet?.();
            await state.heldGetPromise;
            await flush();

            const getsBeforePollWindow = state.getCalls;
            for (let i = 0; i < 4; i += 1) {
              await act(async () => {
                vi.advanceTimersByTime(15_000);
              });
              await flush();
            }

            expect(state.postCalls).toBe(1);
            // Settings must NOT enter 15s polling after recovering.
            expect(state.getCalls - getsBeforePollWindow).toBe(0);
            expect(visibleTexts(settingsBinding)).toContain(transition.expectedLabel);
            expect(visibleTexts(settingsBinding)).not.toContain(
              transition.forbiddenLabel,
            );
            expect(visibleTexts(settingsBinding).join("\n")).toContain(
              transition.failurePrefix,
            );
            expect(hasEnabledButton(settingsBinding, transition.expectedButton)).toBe(
              true,
            );
            expect(
              hasEnabledButton(settingsBinding, transition.forbiddenButton),
            ).toBe(false);
          } finally {
            await act(async () => {
              settingsBinding.unmount();
            });
            vi.unstubAllGlobals();
            mockState.customClient = null;
          }
        }

        // 2) Non-overlapping control: focus GET delivers BEFORE POST 4xx -> 0 extra GETs after rejection.
        {
          const state = setupRound10eFetch(transition.initialState);
          let settingsBinding!: Renderer;
          await act(async () => {
            settingsBinding = create(<PlatformBinding />) as Renderer;
          });
          await flush();

          try {
            state.bindingState = transition.nextState;
            await act(async () => {
              for (const cb of focusCallbacks) cb();
            });
            await flush();

            expect(visibleTexts(settingsBinding)).toContain(transition.expectedLabel);
            const buttonLabel = transition.expectedButton;
            const expectedFailurePrefix =
              buttonLabel === "綁定帳號" ? "綁定失敗" : "解除綁定失敗";
            const getsBeforePost = state.getCalls;

            state.forcePostError = { ...rejection };
            await triggerConfirmedPress(settingsBinding, buttonLabel);
            await flush();

            expect(state.postCalls).toBe(1);
            expect(state.getCalls).toBe(getsBeforePost);
            expect(visibleTexts(settingsBinding)).toContain(transition.expectedLabel);
            expect(visibleTexts(settingsBinding).join("\n")).toContain(
              expectedFailurePrefix,
            );
            expect(hasEnabledButton(settingsBinding, buttonLabel)).toBe(true);
          } finally {
            await act(async () => {
              settingsBinding.unmount();
            });
            vi.unstubAllGlobals();
            mockState.customClient = null;
          }
        }
      }
    }
  });

  it("dual-mounted PlatformBinding + PlatformPresenceScreen: Settings focus GET in-flight across 2 initiators x 2 transitions x 2 delivery orders converges both tabs (8/8)", async () => {
    const dualTransitions = [
      {
        name: "bound_online -> incident_hold",
        initialState: "bound_online" as const,
        nextState: "incident_hold" as const,
        buttonToTap: "解除綁定",
        failurePrefix: "解除綁定失敗",
        expectedSettingsLabel: "事故暫停中",
        forbiddenSettingsLabel: "可接單",
        expectedPresenceLabel: "事故暫停中",
        forbiddenPresenceLabel: "可以接單",
        expectedButton: "解除綁定",
      },
      {
        name: "not_bound -> bound_online",
        initialState: "not_bound" as const,
        nextState: "bound_online" as const,
        buttonToTap: "綁定帳號",
        failurePrefix: "綁定失敗",
        expectedSettingsLabel: "可接單",
        forbiddenSettingsLabel: "尚未綁定",
        expectedPresenceLabel: "可以接單",
        forbiddenPresenceLabel: "尚未綁定",
        expectedButton: "解除綁定",
      },
    ] as const;

    for (const initiator of ["settings", "presence"] as const) {
      for (const transition of dualTransitions) {
        for (const order of ["get_before_403", "get_after_403"] as const) {
          const state = setupRound10eFetch(transition.initialState);
          let presenceScreen!: Renderer;
          let settingsBinding!: Renderer;

          await act(async () => {
            presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
          });
          const beforeSettingsCallbacks = new Set(focusCallbacks);
          await act(async () => {
            settingsBinding = create(<PlatformBinding />) as Renderer;
          });
          await flush();
          const settingsFocusCbs = [...focusCallbacks].filter(
            (cb) => !beforeSettingsCallbacks.has(cb),
          );
          expect(settingsFocusCbs.length).toBeGreaterThan(0);

          try {
            // Backend moves to nextState; trigger ONLY Settings focus GET and hold it in flight.
            state.bindingState = transition.nextState;
            state.holdNextGet = true;
            await act(async () => {
              for (const cb of settingsFocusCbs) cb();
            });
            await flush();
            expect(state.releaseHeldGet).not.toBeNull();

            const activeTab =
              initiator === "settings" ? settingsBinding : presenceScreen;
            const peerTab =
              initiator === "settings" ? presenceScreen : settingsBinding;

            if (order === "get_before_403") {
              // Hold POST 403 as well, deliver held focus GET first while POST is in flight, then deliver 403.
              state.holdNextPostError = {
                status: 403,
                code: "FORBIDDEN",
                message: "Forbidden",
              };
              await triggerConfirmedPress(activeTab, transition.buttonToTap);
              await flush();
              expect(state.releaseHeldPostError).not.toBeNull();

              state.releaseHeldGet?.();
              await state.heldGetPromise;
              await flush();

              state.releaseHeldPostError?.();
              await state.heldPostPromise;
              await flush();
            } else {
              // Deliver POST 403 first, then deliver held focus GET.
              state.forcePostError = {
                status: 403,
                code: "FORBIDDEN",
                message: "Forbidden",
              };
              await triggerConfirmedPress(activeTab, transition.buttonToTap);
              await flush();

              state.releaseHeldGet?.();
              await state.heldGetPromise;
              await flush();
            }

            // Advance 4 x 15s: only PlatformPresenceScreen polls (4 GETs); Settings does not poll.
            const getsBefore60s = state.getCalls;
            for (let i = 0; i < 4; i += 1) {
              await act(async () => {
                vi.advanceTimersByTime(15_000);
              });
              await flush();
            }

            expect(state.postCalls).toBe(1);
            expect(state.getCalls - getsBefore60s).toBe(4);
            expect(visibleTexts(settingsBinding)).toContain(
              transition.expectedSettingsLabel,
            );
            expect(visibleTexts(settingsBinding)).not.toContain(
              transition.forbiddenSettingsLabel,
            );
            expect(visibleTexts(presenceScreen)).toContain(
              transition.expectedPresenceLabel,
            );
            expect(visibleTexts(presenceScreen)).not.toContain(
              transition.forbiddenPresenceLabel,
            );
            expect(
              hasEnabledButton(settingsBinding, transition.expectedButton),
            ).toBe(true);
            expect(
              hasEnabledButton(presenceScreen, transition.expectedButton),
            ).toBe(true);
            expect(visibleTexts(activeTab).join("\n")).toContain(
              transition.failurePrefix,
            );
            expect(visibleTexts(peerTab).join("\n")).not.toContain(
              transition.failurePrefix,
            );
          } finally {
            await act(async () => {
              settingsBinding.unmount();
              presenceScreen.unmount();
            });
            vi.unstubAllGlobals();
            mockState.customClient = null;
          }
        }
      }
    }
  });

  it("preserves no-overlap GET count, stale-response protection, logout/cross-driver isolation, and distinguishes continuous 503 read failure vs confirmed uncommitted", async () => {
    // 1) No-overlap 4xx from either tab on dual-mounted views triggers 0 extra GETs.
    {
      const state = setupRound10eFetch("bound_online");
      let presenceScreen!: Renderer;
      let settingsBinding!: Renderer;
      await act(async () => {
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
        settingsBinding = create(<PlatformBinding />) as Renderer;
      });
      await flush();

      try {
        for (const tab of [settingsBinding, presenceScreen]) {
          const getsBefore = state.getCalls;
          state.forcePostError = {
            status: 403,
            code: "FORBIDDEN",
            message: "Forbidden",
          };
          await triggerConfirmedPress(tab, "解除綁定");
          await flush();
          expect(state.getCalls).toBe(getsBefore);
          expect(visibleTexts(tab).join("\n")).toContain("解除綁定失敗");
        }
      } finally {
        await act(async () => {
          settingsBinding.unmount();
          presenceScreen.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }

    // 2) Stale GET + newer successful peer mutation: old focus GET and 403 never overwrite newer settled state.
    {
      const state = setupRound10eFetch("not_bound");
      let presenceScreen!: Renderer;
      let settingsBinding!: Renderer;
      await act(async () => {
        presenceScreen = create(<PlatformPresenceScreen />) as Renderer;
      });
      const beforeSettingsCbs = new Set(focusCallbacks);
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
      });
      await flush();
      const settingsFocusCbs = [...focusCallbacks].filter(
        (cb) => !beforeSettingsCbs.has(cb),
      );

      try {
        // Hold old Settings focus GET returning not_bound, then hold Settings POST bind returning 403.
        state.holdNextGet = true;
        await act(async () => {
          for (const cb of settingsFocusCbs) cb();
        });
        await flush();

        state.holdNextPostError = {
          status: 403,
          code: "FORBIDDEN",
          message: "Forbidden",
        };
        await triggerConfirmedPress(settingsBinding, "綁定帳號");
        await flush();

        // Meanwhile PlatformPresenceScreen successfully binds on the server.
        await triggerConfirmedPress(presenceScreen, "綁定帳號");
        await flush();
        expect(state.bindingState).toBe("bound_offline");
        expect(visibleTexts(settingsBinding)).toContain("已綁定．離線");
        expect(visibleTexts(presenceScreen)).toContain("離線");

        // Now deliver the old held not_bound GET and old held 403 -> bound_offline must NOT revert.
        state.releaseHeldGet?.();
        await state.heldGetPromise;
        state.releaseHeldPostError?.();
        await state.heldPostPromise;
        await flush();

        expect(visibleTexts(settingsBinding)).toContain("已綁定．離線");
        expect(visibleTexts(presenceScreen)).toContain("離線");
        expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(true);
        expect(hasEnabledButton(presenceScreen, "解除綁定")).toBe(true);
      } finally {
        await act(async () => {
          settingsBinding.unmount();
          presenceScreen.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }

    // 3) Logout cache-clear isolation while focus GET + 403 POST are both in flight.
    {
      const state = setupRound10eFetch("bound_online", "driver-A");
      let settingsBinding!: Renderer;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
      });
      await flush();

      try {
        state.holdNextGet = true;
        await act(async () => {
          for (const cb of focusCallbacks) cb();
        });
        await flush();

        state.holdNextPostError = {
          status: 403,
          code: "FORBIDDEN",
          message: "Forbidden",
        };
        await triggerConfirmedPress(settingsBinding, "解除綁定");
        await flush();

        // Logout / switch to Driver B (not_bound) before Driver A's GET & 403 settle.
        state.driverId = "driver-B";
        state.bindingState = "not_bound";
        mockState.customClient = createDriverClient(
          "https://driver.test",
          "driver-B",
        );
        await act(async () => {
          for (const handler of cacheClearHandlers) handler();
        });
        await act(async () => {
          for (const cb of focusCallbacks) cb();
        });
        await flush();

        const getsAfterDriverBLoad = state.getCalls;
        state.releaseHeldGet?.();
        await state.heldGetPromise;
        state.releaseHeldPostError?.();
        await state.heldPostPromise;
        await flush();

        expect(state.getCalls).toBe(getsAfterDriverBLoad);
        expect(visibleTexts(settingsBinding)).toContain("尚未綁定");
        expect(visibleTexts(settingsBinding).join("\n")).not.toContain(
          "解除綁定失敗",
        );
        expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(true);
      } finally {
        await act(async () => {
          settingsBinding.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }

    // 4) Cross-driver isolation: concurrent Driver A (held focus GET) and Driver B (POST 403).
    {
      const state = setupRound10eFetch("bound_online", "driver-iso-1");
      let screenA!: Renderer;
      await act(async () => {
        screenA = create(<PlatformBinding />) as Renderer;
      });
      const beforeBCbs = new Set(focusCallbacks);
      await flush();

      state.driverId = "driver-iso-2";
      state.bindingState = "bound_online";
      mockState.customClient = createDriverClient(
        "https://driver.test",
        "driver-iso-2",
      );
      let screenB!: Renderer;
      await act(async () => {
        screenB = create(<PlatformBinding />) as Renderer;
      });
      await flush();
      const focusCbsA = [...beforeBCbs];

      try {
        // Hold Driver A focus GET returning incident_hold.
        state.driverId = "driver-iso-1";
        state.bindingState = "incident_hold";
        state.holdNextGet = true;
        await act(async () => {
          for (const cb of focusCbsA) cb();
        });
        await flush();

        // Driver B triggers POST 403 -> must NOT trigger extra GET on Driver A or invalidate Driver A's GET.
        const getsBeforeBPost = state.getCalls;
        state.driverId = "driver-iso-2";
        state.forcePostError = {
          status: 403,
          code: "FORBIDDEN",
          message: "Forbidden",
        };
        await triggerConfirmedPress(screenB, "解除綁定");
        await flush();
        expect(state.getCalls).toBe(getsBeforeBPost);

        // Delivering Driver A's held GET updates Driver A cleanly to incident_hold with 0 extra GETs.
        state.releaseHeldGet?.();
        await state.heldGetPromise;
        await flush();

        expect(state.getCalls).toBe(getsBeforeBPost);
        expect(visibleTexts(screenA)).toContain("事故暫停中");
        expect(visibleTexts(screenB)).toContain("可接單");
      } finally {
        await act(async () => {
          screenA.unmount();
          screenB.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }

    // 5) Non-blocking observation check: continuous 503 read failures vs confirmed uncommitted.
    // When POST times out and subsequent recovery GETs fail with 503 for 120s (8 x 15s),
    // the 4-check/45s counter only counts successful old-state reads, so button stays disabled
    // until network recovers (11th GET) and then converges & stops polling.
    {
      const state = setupRound10eFetch("not_bound");
      let settingsBinding!: Renderer;
      await act(async () => {
        settingsBinding = create(<PlatformBinding />) as Renderer;
      });
      await flush();

      try {
        state.holdTimeoutPost = true;
        await triggerConfirmedPress(settingsBinding, "綁定帳號");

        state.failGetsWith503 = true;
        await act(async () => {
          vi.advanceTimersByTime(30_001);
        });
        await flush();

        for (let i = 0; i < 8; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }

        // 1 initial GET + 1 immediate recovery GET + 8 x 15s polling GETs = 10 GETs, 1 POST, button disabled.
        expect(state.postCalls).toBe(1);
        expect(state.getCalls).toBe(10);
        expect(hasDisabledButton(settingsBinding, "綁定帳號")).toBe(true);
        expect(hasEnabledButton(settingsBinding, "綁定帳號")).toBe(false);

        // Backend commit succeeds and network recovers -> next 15s GET (#11) converges & stops polling.
        state.releaseServerWrite?.();
        await state.serverWritePromise;
        state.failGetsWith503 = false;

        await act(async () => {
          vi.advanceTimersByTime(15_000);
        });
        await flush();

        expect(state.getCalls).toBe(11);
        expect(visibleTexts(settingsBinding)).toContain("已綁定．離線");
        expect(hasEnabledButton(settingsBinding, "解除綁定")).toBe(true);

        const getsAfterConverge = state.getCalls;
        for (let i = 0; i < 4; i += 1) {
          await act(async () => {
            vi.advanceTimersByTime(15_000);
          });
          await flush();
        }
        expect(state.getCalls).toBe(getsAfterConverge);
      } finally {
        await act(async () => {
          settingsBinding.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }
  });

  it("Round 13 Finding 3: POST Network request failed locks/cancels already-open confirmations on the peer tab across all 4 combos (even when immediate follow-up GET fails), recovers after bounded checks, and preserves 4xx/driver isolation", async () => {
    const setupNetworkFailureFetch = (
      initialState: ServerBindingState,
      driverId = "driver-sync-001",
    ) => {
      const state = {
        driverId,
        bindingState: initialState,
        postCalls: 0,
        getCalls: 0,
        failNextPostNetwork: false,
        failNextGetNetwork: false,
        forcePostError: null as { status: number; code: string; message: string } | null,
      };
      const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = typeof input === "string" ? input : String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.includes("/api/platform-presence")) {
          state.getCalls += 1;
          if (state.failNextGetNetwork) {
            state.failNextGetNetwork = false;
            throw new TypeError("Network request failed");
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: makeControllerSummary(state.driverId, state.bindingState),
            }),
          };
        }
        if (
          method === "POST" &&
          (url.endsWith("/api/platform-presence/bind") ||
            url.endsWith("/api/platform-presence/unbind"))
        ) {
          state.postCalls += 1;
          const isBind = url.endsWith("/api/platform-presence/bind");
          if (state.failNextPostNetwork) {
            state.failNextPostNetwork = false;
            throw new TypeError("Network request failed");
          }
          if (state.forcePostError) {
            const errSpec = state.forcePostError;
            state.forcePostError = null;
            return {
              ok: false,
              status: errSpec.status,
              text: async () =>
                JSON.stringify({
                  error: {
                    code: errSpec.code,
                    message: errSpec.message,
                    retryable: false,
                  },
                }),
            };
          }
          state.bindingState = isBind ? "bound_offline" : "not_bound";
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: makeControllerSummary(state.driverId, state.bindingState)
                .bindablePlatforms[0],
            }),
          };
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);
      mockState.customClient = createDriverClient("https://driver.test", driverId);
      return state;
    };

    // 1) All 4 combinations (bind/unbind x settings/presence) + follow-up GET failure
    for (const action of ["bind", "unbind"] as const) {
      const openBtnLabel = action === "bind" ? "綁定帳號" : "解除綁定";
      const confirmBtnLabel = action === "bind" ? "確認綁定" : "確認解除綁定";
      const initialState: ServerBindingState =
        action === "bind" ? "not_bound" : "bound_offline";

      for (const initiator of ["settings", "presence"] as const) {
        for (const failFollowUpGet of [false, true] as const) {
          const state = setupNetworkFailureFetch(initialState);
          let settings!: Renderer;
          let presence!: Renderer;
          await act(async () => {
            settings = create(<PlatformBinding />) as Renderer;
            presence = create(<PlatformPresenceScreen />) as Renderer;
          });
          await flush();

          try {
            await openConfirmationPanel(settings, openBtnLabel, "原因一");
            await openConfirmationPanel(presence, openBtnLabel, "原因二");

            const page1 = initiator === "settings" ? settings : presence;
            const page2 = initiator === "settings" ? presence : settings;

            state.failNextPostNetwork = true;
            state.failNextGetNetwork = failFollowUpGet;

            await act(async () => {
              (findButtonByText(page1, confirmBtnLabel).props.onPress as () => void)();
            });
            await flush();

            // Focus GET on peer tab returns unchanged state (within 4 checks / 45s)
            await act(async () => {
              for (const cb of focusCallbacks) cb();
            });
            await flush();

            expect(state.postCalls).toBe(1);
            expect(hasEnabledButton(page2, confirmBtnLabel)).toBe(false);
            expect(hasDisabledButton(page2, openBtnLabel)).toBe(true);
            expect(hasEnabledButton(page2, openBtnLabel)).toBe(false);

            // Bounded recovery: advance past 45s + 15s poll so pending outcome expires -> unlocks fresh operation
            await act(async () => {
              vi.advanceTimersByTime(60_000);
            });
            await flush();

            expect(hasEnabledButton(page2, openBtnLabel)).toBe(true);
            await triggerConfirmedPress(page2, openBtnLabel, "恢復後重送");
            await flush();
            expect(state.postCalls).toBe(2);
          } finally {
            await act(async () => {
              settings.unmount();
              presence.unmount();
            });
            vi.unstubAllGlobals();
            mockState.customClient = null;
          }
        }
      }
    }

    // 2) Explicit 4xx does NOT lock peer confirmation; different driver is isolated
    {
      const state = setupNetworkFailureFetch("not_bound", "driver-sync-001");
      let settings1!: Renderer;
      let presence1!: Renderer;
      await act(async () => {
        settings1 = create(<PlatformBinding />) as Renderer;
        presence1 = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      const beforeDriver2Cbs = new Set(focusCallbacks);
      mockState.customClient = createDriverClient("https://driver.test", "driver-sync-002");
      state.driverId = "driver-sync-002";
      let presence2!: Renderer;
      await act(async () => {
        presence2 = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        // Explicit 400 from settings1 does not lock presence1's open bind confirmation
        state.driverId = "driver-sync-001";
        await openConfirmationPanel(presence1, "綁定帳號");
        state.forcePostError = {
          status: 400,
          code: "PLATFORM_BINDING_UNSUPPORTED",
          message: "Bad request",
        };
        await triggerConfirmedPress(settings1, "綁定帳號");
        await flush();

        expect(hasEnabledButton(presence1, "確認綁定")).toBe(true);

        // Network failure on driver-sync-001 does NOT lock driver-sync-002's open confirmation
        await openConfirmationPanel(presence2, "綁定帳號");
        state.failNextPostNetwork = true;
        await act(async () => {
          (findButtonByText(presence1, "確認綁定").props.onPress as () => void)();
        });
        await flush();

        expect(hasEnabledButton(presence1, "確認綁定")).toBe(false);
        expect(hasEnabledButton(presence2, "確認綁定")).toBe(true);
        // Triggering focus on driver-sync-001 only affects driver-sync-001
        await act(async () => {
          for (const cb of beforeDriver2Cbs) cb();
        });
        await flush();
        expect(hasEnabledButton(presence2, "確認綁定")).toBe(true);
      } finally {
        await act(async () => {
          settings1.unmount();
          presence1.unmount();
          presence2.unmount();
        });
        vi.unstubAllGlobals();
        mockState.customClient = null;
      }
    }
  });
});
