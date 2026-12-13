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

      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
        (findButtonByText(presenceScreen, "綁定帳號").props.onPress as () => void)();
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

      await act(async () => {
        (findButtonByText(settingsBinding, "解除綁定").props.onPress as () => void)();
        (findButtonByText(presenceScreen, "解除綁定").props.onPress as () => void)();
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
      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });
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
      await act(async () => {
        (findButtonByText(presenceScreen, "解除綁定").props.onPress as () => void)();
      });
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
      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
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
      await act(async () => {
        (findButtonByText(settingsBinding, "解除綁定").props.onPress as () => void)();
      });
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
      await act(async () => {
        const bindB = findButtonByText(screenIsoB, "綁定帳號").props.onPress as () => void;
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

      await act(async () => {
        (findButtonByText(settingsBinding, "解除綁定").props.onPress as () => void)();
      });
      expect(mockState.accountsByDriver.get("driver-sync-001")).toBeNull();

      // PlatformPresenceScreen focuses -> GET sees not_bound -> user taps 綁定帳號 -> POST + both tabs refresh to bound_offline.
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();
      expect(visibleTexts(presenceScreen)).toContain("綁定帳號");

      await act(async () => {
        (findButtonByText(presenceScreen, "綁定帳號").props.onPress as () => void)();
      });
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

      await act(async () => {
        (findButtonByText(presenceScreen, "解除綁定").props.onPress as () => void)();
      });

      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();
      expect(visibleTexts(settingsBinding)).toContain("綁定帳號");

      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });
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

        await act(async () => {
          (findButtonByText(firstTab, "綁定帳號").props.onPress as () => void)();
        });

        await act(async () => {
          for (const cb of focusCallbacks) cb();
        });
        await flush();
        expect(visibleTexts(secondTab)).toContain("解除綁定");

        await act(async () => {
          (findButtonByText(secondTab, "解除綁定").props.onPress as () => void)();
        });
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

      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });

      await act(async () => {
        (findButtonByText(presenceScreen, "綁定帳號").props.onPress as () => void)();
      });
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

      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });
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

      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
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

        await act(async () => {
          (findButtonByText(activeTab, "解除綁定").props.onPress as () => void)();
        });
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

      await act(async () => {
        (findButtonByText(settingsBinding, "解除綁定").props.onPress as () => void)();
      });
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

      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });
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

      await act(async () => {
        (findButtonByText(presenceScreen, "解除綁定").props.onPress as () => void)();
        (findButtonByText(settingsBinding, "解除綁定").props.onPress as () => void)();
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

        await act(async () => {
          (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
        });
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
      await act(async () => {
        (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
      });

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

      await act(async () => {
        (findButtonByText(screenA, "綁定帳號").props.onPress as () => void)();
      });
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
          await act(async () => {
            (findButtonByText(activeTab, "解除綁定").props.onPress as () => void)();
          });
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
      await act(async () => {
        (findButtonByText(presenceControl, "解除綁定").props.onPress as () => void)();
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
      await act(async () => {
        (findButtonByText(presenceScreen, "解除綁定").props.onPress as () => void)();
      });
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

        await act(async () => {
          (findButtonByText(settingsBinding, initialButton).props.onPress as () => void)();
        });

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

          await act(async () => {
            (findButtonByText(activeTab, initialButton).props.onPress as () => void)();
          });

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

        await act(async () => {
          (findButtonByText(settingsBinding, initialButton).props.onPress as () => void)();
        });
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
        await act(async () => {
          (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
        });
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
        await act(async () => {
          (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
        });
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

        await act(async () => {
          (findButtonByText(presenceScreen, initialButton).props.onPress as () => void)();
        });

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

        await act(async () => {
          (findButtonByText(presenceScreen, initialButton).props.onPress as () => void)();
        });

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
        await act(async () => {
          (findButtonByText(presenceScreen, "綁定帳號").props.onPress as () => void)();
        });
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
        await act(async () => {
          (findButtonByText(settingsBinding, "綁定帳號").props.onPress as () => void)();
        });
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
        await act(async () => {
          (findButtonByText(presenceScreen, "綁定帳號").props.onPress as () => void)();
        });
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
