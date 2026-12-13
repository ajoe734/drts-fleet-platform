import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  getDriverClient: () => ({ getPlatformPresence, post }),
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
  return {
    driverId,
    platformCode: "forwarder_sandbox",
    status: "offline",
    bindingState: accountId ? "bound_offline" : "not_bound",
    accountId,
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

beforeEach(() => {
  vi.useFakeTimers();
  mockState.currentDriverId = "driver-sync-001";
  mockState.accountsByDriver.clear();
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
      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });
      await flush();

      expect(visibleTexts(settingsBinding)).toContain("解除綁定");
      expect(visibleTexts(settingsBinding)).toContain("已綁定．離線");
      expect(visibleTexts(presenceScreen)).toContain("解除綁定");
      expect(visibleTexts(presenceScreen)).toContain("離線");

      // 2) Unbind on mounted PlatformPresenceScreen -> mounted Settings PlatformBinding immediately updates to not_bound / 綁定帳號 (no 409 loop).
      await act(async () => {
        (findButtonByText(presenceScreen, "解除綁定").props.onPress as () => void)();
      });
      await flush();

      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");
      expect(visibleTexts(presenceScreen)).toContain("尚未綁定");
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");
      expect(visibleTexts(settingsBinding)).toContain("尚未綁定");

      // 3) Re-bind on Settings PlatformBinding succeeds cleanly with no 409.
      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });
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
      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });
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
      await act(async () => {
        (findButtonByText(settingsBinding, "解除綁定").props.onPress as () => void)();
      });
      await flush();

      // After 409, component must have refreshed from server truth to show 綁定帳號.
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");

      // Next tap binds cleanly without getting stuck in 409.
      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });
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
        await act(async () => {
          (findButtonByText(presenceScreen, "綁定帳號").props.onPress as () => void)();
        });
        await flush();

        // After 409 PLATFORM_ACCOUNT_ALREADY_BOUND, PlatformPresenceScreen auto-refreshes to 解除綁定,
        // and the next tap unbinds cleanly.
        expect(visibleTexts(presenceScreen)).toContain("解除綁定");
        await act(async () => {
          (findButtonByText(presenceScreen, "解除綁定").props.onPress as () => void)();
        });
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
      await act(async () => {
        (findButtonByText(screenB, "綁定帳號").props.onPress as () => void)();
      });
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
