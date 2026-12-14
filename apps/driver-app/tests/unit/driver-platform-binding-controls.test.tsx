import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDriverClient } from "@drts/api-client";
import type {
  PlatformBindingState,
  PlatformCode,
  PlatformEligibility,
  PlatformPresenceRecord,
  PlatformPresenceSummary,
  ResourceActionDescriptor,
} from "@drts/contracts";
import { commitDriverLocale, resetDriverLocale } from "../../lib/driver-locale";

const { mockState, focusCallbacks, cacheClearHandlers } = vi.hoisted(() => ({
  mockState: {
    locale: "zh-TW" as "zh-TW" | "en",
    customClient: null as ReturnType<typeof createDriverClient> | null,
  },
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
vi.mock("@drts/contracts", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "../../../../packages/contracts/src/index",
  );
  return actual;
});

vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => mockState.customClient,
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
    useDriverLocale: () => mockState.locale,
    useDriverStringResources: () => getDriverStringResources(mockState.locale),
  };
});

import PlatformPresenceScreen from "../../app/platform-presence";
import { PlatformBinding } from "../../components/platform-binding";

type TestNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: (TestNode | string)[];
};

type Renderer = ReactTestRenderer & {
  root: { findAll(predicate: (node: TestNode) => boolean): TestNode[] };
};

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

function findButtonsByText(
  screen: Renderer,
  label: string,
  options?: { includeDisabled?: boolean },
): TestNode[] {
  return screen.root.findAll(
    (node) =>
      (node.type === "TouchableOpacity" || node.type === "Pressable") &&
      (options?.includeDisabled
        ? Boolean(node.props.disabled || typeof node.props.onPress === "function")
        : typeof node.props.onPress === "function" && !node.props.disabled) &&
      flattenChildren(node.props.children).includes(label),
  );
}

function findButtonByText(screen: Renderer, label: string): TestNode {
  const matches = findButtonsByText(screen, label);
  if (matches.length === 0) {
    throw new Error(`Enabled button with label "${label}" not found`);
  }
  return matches[0]!;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function maskAccountId(accountId: string | null): string | null {
  const trimmed = accountId?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 2) return "••";
  if (trimmed.length <= 6) {
    return `${trimmed.slice(0, 1)}•••${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 2)}••••${trimmed.slice(-4)}`;
}

interface MockServerState {
  driverId: string;
  withAdapter: boolean;
  selfServiceEnabled: boolean;
  sandboxAccountId: string | null;
  sandboxEpoch: string | null;
  sandboxOnline: boolean;
  sandboxBusy: boolean;
  incidentHeld: boolean;
  onLeave: boolean;
  reauthRequired: boolean;
  eligibility: PlatformEligibility;
  adapterStatus: "healthy" | "degraded" | "down";
  realPlatforms: Array<{
    platformCode: PlatformCode;
    accountId: string;
    status: "offline" | "online" | "busy";
    bindingState: PlatformBindingState;
    eligibility: PlatformEligibility;
  }>;
  stripActions?: boolean;
  epochSeq: number;
}

function setupContractFetchHarness(options?: Partial<MockServerState>) {
  const state: MockServerState = {
    driverId: options?.driverId ?? "driver-controls-001",
    withAdapter: options?.withAdapter ?? true,
    selfServiceEnabled: options?.selfServiceEnabled ?? true,
    sandboxAccountId: options?.sandboxAccountId ?? null,
    sandboxEpoch: options?.sandboxEpoch ?? null,
    sandboxOnline: options?.sandboxOnline ?? false,
    sandboxBusy: options?.sandboxBusy ?? false,
    incidentHeld: options?.incidentHeld ?? false,
    onLeave: options?.onLeave ?? false,
    reauthRequired: options?.reauthRequired ?? false,
    eligibility: options?.eligibility ?? "eligible",
    adapterStatus: options?.adapterStatus ?? "healthy",
    realPlatforms: options?.realPlatforms ?? [],
    stripActions: options?.stripActions ?? false,
    epochSeq: options?.epochSeq ?? 1,
  };

  function computeSandboxActions(): ResourceActionDescriptor[] {
    if (
      state.stripActions ||
      !state.withAdapter ||
      !state.selfServiceEnabled
    ) {
      return [];
    }
    if (!state.sandboxAccountId) {
      return [{ action: "bind", enabled: true, riskLevel: "medium" }];
    }
    const actions: ResourceActionDescriptor[] = [];
    if (state.sandboxBusy) {
      actions.push({
        action: "go_offline",
        enabled: false,
        disabledReasonCode: "DRIVER_BUSY",
        riskLevel: "medium",
      });
    } else if (state.sandboxOnline) {
      actions.push({ action: "go_offline", enabled: true, riskLevel: "medium" });
    } else {
      let disabledReasonCode: string | undefined;
      if (state.incidentHeld) {
        disabledReasonCode = "INCIDENT_HOLD";
      } else if (state.onLeave) {
        disabledReasonCode = "DRIVER_ON_LEAVE";
      } else if (state.eligibility === "ineligible") {
        disabledReasonCode = "DRIVER_INELIGIBLE";
      } else if (state.reauthRequired) {
        disabledReasonCode = "REAUTH_REQUIRED";
      } else if (state.adapterStatus !== "healthy") {
        disabledReasonCode = "ADAPTER_UNAVAILABLE";
      }
      actions.push({
        action: "go_online",
        enabled: !disabledReasonCode,
        disabledReasonCode,
        riskLevel: "medium",
      });
    }
    if (state.sandboxBusy) {
      actions.push({
        action: "unbind",
        enabled: false,
        disabledReasonCode: "DRIVER_BUSY",
        requiresReason: true,
        riskLevel: "high",
      });
    } else {
      actions.push({
        action: "unbind",
        enabled: true,
        requiresReason: true,
        riskLevel: "high",
      });
    }
    return actions;
  }

  function computeSandboxBindingState(): PlatformBindingState {
    if (!state.sandboxAccountId) return "not_bound";
    if (state.incidentHeld) return "incident_hold";
    if (state.onLeave || state.eligibility === "ineligible") return "suspended";
    if (state.reauthRequired) return "reauth_required";
    if (state.sandboxOnline && state.adapterStatus !== "healthy") {
      return "degraded";
    }
    return state.sandboxBusy || state.sandboxOnline
      ? "bound_online"
      : "bound_offline";
  }

  function buildSandboxRecord(): PlatformPresenceRecord {
    const bound = Boolean(state.sandboxAccountId);
    const bindingState = computeSandboxBindingState();
    const status = !bound
      ? "offline"
      : state.sandboxBusy
        ? "busy"
        : state.sandboxOnline
          ? "online"
          : "offline";
    return {
      driverId: state.driverId,
      platformCode: "forwarder_sandbox",
      status,
      bindingState,
      accountId: state.sandboxAccountId,
      maskedAccountId: maskAccountId(state.sandboxAccountId),
      bindingEpoch: state.sandboxEpoch,
      driverSelfServiceBinding:
        !state.stripActions && state.withAdapter && state.selfServiceEnabled,
      availableActions: computeSandboxActions(),
      eligibility: bound ? state.eligibility : "pending",
      reauthRequired: state.reauthRequired,
      tokenExpiresAt: null,
      lastOnlineAt: null,
      lastOfflineAt: null,
      lastHeartbeatAt:
        state.sandboxBusy || state.sandboxOnline ? "2026-12-13T10:00:00Z" : null,
      updatedAt: "2026-12-13T10:00:00Z",
      canReceiveOrders: bindingState === "bound_online" && !state.sandboxBusy,
    };
  }

  function buildSummary(): PlatformPresenceSummary {
    const presences: PlatformPresenceRecord[] = state.realPlatforms.map(
      (entry) => ({
        driverId: state.driverId,
        platformCode: entry.platformCode,
        status: entry.status,
        bindingState: entry.bindingState,
        accountId: entry.accountId,
        maskedAccountId: maskAccountId(entry.accountId),
        bindingEpoch: `epoch-${entry.platformCode}`,
        driverSelfServiceBinding: false,
        availableActions: [],
        eligibility: entry.eligibility,
        reauthRequired: false,
        tokenExpiresAt: null,
        lastOnlineAt: null,
        lastOfflineAt: null,
        lastHeartbeatAt: null,
        updatedAt: "2026-12-13T10:00:00Z",
        canReceiveOrders: entry.bindingState === "bound_online",
      }),
    );

    const sandboxRec = buildSandboxRecord();
    if (state.sandboxAccountId) {
      presences.push(sandboxRec);
    }

    const bindablePlatforms =
      state.withAdapter && state.selfServiceEnabled ? [sandboxRec] : [];

    return {
      driverId: state.driverId,
      presences,
      bindablePlatforms,
      driverSuppression: {
        incidentHeld: state.incidentHeld,
        onLeave: state.onLeave,
      },
      adapterStatuses: bindablePlatforms.map((item) => ({
        platformCode: item.platformCode,
        status: state.adapterStatus,
        blockingReason: null,
        lastSyncAt: null,
      })),
    };
  }

  function nextEpoch(): string {
    const seq = state.epochSeq;
    state.epochSeq += 1;
    return `epoch-${seq}`;
  }

  const requests: Array<{
    method: string;
    url: string;
    body: Record<string, unknown> | undefined;
  }> = [];

  function jsonResponse(status: number, payload: unknown) {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    };
  }

  function verifyExpected(body: Record<string, unknown> | undefined): unknown {
    const expAccount = body?.expectedAccountId;
    const expEpoch = body?.expectedBindingEpoch;
    if (
      typeof expAccount !== "string" ||
      !expAccount.trim() ||
      expEpoch === undefined ||
      (expEpoch !== null && (typeof expEpoch !== "string" || !expEpoch.trim()))
    ) {
      return jsonResponse(400, {
        ok: false,
        error: {
          code: "PLATFORM_BINDING_CONFIRMATION_REQUIRED",
          message: "Confirmation target and epoch are required.",
        },
      });
    }
    if (expAccount.trim() !== state.sandboxAccountId || expEpoch !== state.sandboxEpoch) {
      return jsonResponse(409, {
        ok: false,
        error: {
          code: "PLATFORM_BINDING_CHANGED",
          message:
            "The bound forwarder_sandbox session has changed. Reload and confirm the current account before continuing.",
        },
      });
    }
    return null;
  }

  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    requests.push({ method, url, body });

    if (method === "GET" && url.includes("/api/platform-presence")) {
      return jsonResponse(200, { ok: true, data: buildSummary() });
    }

    if (method === "POST" && url.endsWith("/api/platform-presence/bind")) {
      if (!state.withAdapter) {
        return jsonResponse(400, {
          ok: false,
          error: {
            code: "PLATFORM_BINDING_UNSUPPORTED",
            message: "Binding unsupported",
          },
        });
      }
      if (!state.selfServiceEnabled) {
        return jsonResponse(403, {
          ok: false,
          error: {
            code: "PLATFORM_SELF_SERVICE_DISABLED",
            message: "Self service disabled",
          },
        });
      }
      if (state.sandboxAccountId) {
        return jsonResponse(409, {
          ok: false,
          error: {
            code: "PLATFORM_ACCOUNT_ALREADY_BOUND",
            message: "Already bound",
          },
        });
      }
      state.sandboxAccountId =
        typeof body?.accountId === "string" && body.accountId.trim()
          ? body.accountId.trim()
          : `sandbox-${state.driverId}`;
      state.sandboxEpoch = nextEpoch();
      state.sandboxOnline = false;
      return jsonResponse(200, { ok: true, data: buildSandboxRecord() });
    }

    if (method === "POST" && url.endsWith("/api/platform-presence/unbind")) {
      const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
      if (!reason) {
        return jsonResponse(400, {
          ok: false,
          error: {
            code: "PLATFORM_UNBIND_REASON_REQUIRED",
            message: "Reason is required",
          },
        });
      }
      if (!state.sandboxAccountId) {
        return jsonResponse(409, {
          ok: false,
          error: {
            code: "PLATFORM_ACCOUNT_NOT_BOUND",
            message: "Not bound",
          },
        });
      }
      const conflict = verifyExpected(body);
      if (conflict) return conflict;
      if (state.sandboxBusy) {
        return jsonResponse(409, {
          ok: false,
          error: {
            code: "PLATFORM_DRIVER_BUSY",
            message:
              "Platform forwarder_sandbox cannot be unbound while a trip is active.",
          },
        });
      }
      state.sandboxAccountId = null;
      state.sandboxEpoch = null;
      state.sandboxOnline = false;
      return jsonResponse(200, { ok: true, data: buildSandboxRecord() });
    }

    if (method === "POST" && url.endsWith("/api/platform-presence/online")) {
      if (!state.sandboxAccountId) {
        return jsonResponse(409, {
          ok: false,
          error: {
            code: "PLATFORM_ACCOUNT_NOT_BOUND",
            message: "Not bound",
          },
        });
      }
      const conflict = verifyExpected(body);
      if (conflict) return conflict;
      if (state.sandboxBusy) {
        return jsonResponse(409, {
          ok: false,
          error: {
            code: "PLATFORM_DRIVER_BUSY",
            message: "Platform forwarder_sandbox cannot go online while a trip is active.",
          },
        });
      }
      if (state.incidentHeld) {
        return jsonResponse(409, {
          ok: false,
          error: {
            code: "PLATFORM_INCIDENT_HOLD",
            message: "Incident hold is active",
          },
        });
      }
      if (state.onLeave) {
        return jsonResponse(409, {
          ok: false,
          error: {
            code: "PLATFORM_DRIVER_ON_LEAVE",
            message: "Driver is on leave",
          },
        });
      }
      state.sandboxOnline = true;
      return jsonResponse(200, { ok: true, data: buildSandboxRecord() });
    }

    if (method === "POST" && url.endsWith("/api/platform-presence/offline")) {
      if (!state.sandboxAccountId) {
        return jsonResponse(409, {
          ok: false,
          error: {
            code: "PLATFORM_ACCOUNT_NOT_BOUND",
            message: "Not bound",
          },
        });
      }
      const conflict = verifyExpected(body);
      if (conflict) return conflict;
      if (state.sandboxBusy) {
        return jsonResponse(409, {
          ok: false,
          error: {
            code: "PLATFORM_DRIVER_BUSY",
            message: "Platform forwarder_sandbox cannot go offline while a trip is active.",
          },
        });
      }
      state.sandboxOnline = false;
      return jsonResponse(200, { ok: true, data: buildSandboxRecord() });
    }

    throw new Error(`Unhandled ${method} ${url}`);
  });

  vi.stubGlobal("fetch", fetchMock);
  const client = createDriverClient("https://driver.test", state.driverId);
  mockState.customClient = client;

  return { state, client, requests };
}

beforeEach(() => {
  vi.useFakeTimers();
  mockState.locale = "zh-TW";
  commitDriverLocale("zh-TW", "driver-controls-001");
  focusCallbacks.clear();
  cacheClearHandlers.clear();
});

afterEach(() => {
  mockState.customClient = null;
  resetDriverLocale();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Finding 1: stale binding conflict protection, masked account ID, and confirmed/reasoned UI flows", () => {
  it("prevents stale Settings and Presence views showing account A from unbinding or turning offline newly bound account B", async () => {
    const { state, requests } = setupContractFetchHarness({
      sandboxAccountId: "sandbox-A1234",
      sandboxEpoch: "epoch-A",
      sandboxOnline: true,
    });

    let settings!: Renderer;
    let presence!: Renderer;
    await act(async () => {
      settings = create(<PlatformBinding />) as Renderer;
      presence = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      expect(visibleTexts(settings).join("\n")).toContain("sa••••1234");
      expect(visibleTexts(settings).join("\n")).not.toContain("sandbox-A1234");
      expect(visibleTexts(presence).join("\n")).toContain("sa••••1234");
      expect(visibleTexts(presence).join("\n")).not.toContain("sandbox-A1234");

      // Simulate backend swap A -> B (bound_offline) while mounted views remain stale on A online.
      state.sandboxAccountId = "sandbox-B5678";
      state.sandboxEpoch = "epoch-B";
      state.sandboxOnline = false;

      // Stale Settings attempts confirmed unbind targeting A -> rejected 409, B preserved, view reloaded.
      await act(async () => {
        (findButtonByText(settings, "解除綁定").props.onPress as () => void)();
      });
      const settingsInput = settings.root.findAll(
        (node) => node.type === "TextInput",
      )[0]!;
      await act(async () => {
        (settingsInput.props.onChangeText as (value: string) => void)(
          "舊畫面解除綁定 A",
        );
      });
      await act(async () => {
        (findButtonByText(settings, "確認解除綁定").props.onPress as () => void)();
      });
      await flush();

      expect(state.sandboxAccountId).toBe("sandbox-B5678");
      expect(visibleTexts(settings).join("\n")).toContain(
        "平台綁定帳號已於其他畫面變更，已重新載入最新帳號，請確認後再操作。",
      );
      expect(visibleTexts(settings).join("\n")).toContain("sa••••5678");
      expect(visibleTexts(settings).join("\n")).not.toContain("sandbox-B5678");

      const unbindReq = requests.find((r) => r.url.endsWith("/unbind"));
      expect(unbindReq?.body).toMatchObject({
        platformCode: "forwarder_sandbox",
        expectedAccountId: "sandbox-A1234",
        expectedBindingEpoch: "epoch-A",
        reason: "舊畫面解除綁定 A",
      });

      // Move backend to C online and advance Presence poll so Presence holds C online (epoch-C).
      state.sandboxAccountId = "sandbox-C9999";
      state.sandboxEpoch = "epoch-C";
      state.sandboxOnline = true;
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flush();
      expect(visibleTexts(presence).join("\n")).toContain("sa••••9999");

      // Backend swaps C -> B offline silently while Presence still renders C online.
      state.sandboxAccountId = "sandbox-B5678";
      state.sandboxEpoch = "epoch-B";
      state.sandboxOnline = false;

      // Stale PlatformPresenceScreen attempts confirmed offline targeting C -> rejected 409, B preserved & reloaded.
      await act(async () => {
        (findButtonByText(presence, "下線").props.onPress as () => void)();
      });
      await act(async () => {
        (
          findButtonByText(presence, "確認切換平台下線").props
            .onPress as () => void
        )();
      });
      await flush();

      const offlineReq = requests.find((r) => r.url.endsWith("/offline"));
      expect(offlineReq?.body).toMatchObject({
        platformCode: "forwarder_sandbox",
        expectedAccountId: "sandbox-C9999",
        expectedBindingEpoch: "epoch-C",
      });
      expect(state.sandboxAccountId).toBe("sandbox-B5678");
      expect(visibleTexts(presence).join("\n")).toContain(
        "平台綁定帳號已於其他畫面變更，已重新載入最新帳號，請確認後再操作。",
      );
      expect(visibleTexts(presence).join("\n")).toContain("sa••••5678");

      // After reload, PlatformPresenceScreen now holds B's epoch -> fresh confirmed unbind succeeds.
      await act(async () => {
        (findButtonByText(presence, "解除綁定").props.onPress as () => void)();
      });
      const presenceInput = presence.root.findAll(
        (node) => node.type === "TextInput",
      )[0]!;
      await act(async () => {
        (presenceInput.props.onChangeText as (value: string) => void)(
          "確認解除最新綁定 B",
        );
      });
      await act(async () => {
        (findButtonByText(presence, "確認解除綁定").props.onPress as () => void)();
      });
      await flush();

      expect(state.sandboxAccountId).toBeNull();
    } finally {
      await act(async () => {
        settings.unmount();
        presence.unmount();
      });
    }
  });

  it("blocks same-account rebind overwrite using bindingEpoch until reloaded and freshly confirmed", async () => {
    const { state } = setupContractFetchHarness({
      sandboxAccountId: "sandbox-A1234",
      sandboxEpoch: "epoch-1",
      sandboxOnline: false,
    });

    let settings!: Renderer;
    await act(async () => {
      settings = create(<PlatformBinding />) as Renderer;
    });
    await flush();

    try {
      // Unbind and rebind the SAME accountId -> rotated bindingEpoch.
      state.sandboxEpoch = "epoch-2";

      await act(async () => {
        (findButtonByText(settings, "解除綁定").props.onPress as () => void)();
      });
      const reasonInput = settings.root.findAll(
        (node) => node.type === "TextInput",
      )[0]!;
      await act(async () => {
        (reasonInput.props.onChangeText as (value: string) => void)(
          "嘗試以舊 epoch 解綁",
        );
      });
      await act(async () => {
        (findButtonByText(settings, "確認解除綁定").props.onPress as () => void)();
      });
      await flush();

      expect(state.sandboxAccountId).toBe("sandbox-A1234");
      expect(visibleTexts(settings).join("\n")).toContain(
        "平台綁定帳號已於其他畫面變更，已重新載入最新帳號，請確認後再操作。",
      );

      // Fresh confirm with reloaded epoch succeeds.
      await act(async () => {
        (findButtonByText(settings, "解除綁定").props.onPress as () => void)();
      });
      const reloadedInput = settings.root.findAll(
        (node) => node.type === "TextInput",
      )[0]!;
      await act(async () => {
        (reloadedInput.props.onChangeText as (value: string) => void)(
          "已重讀最新 epoch 後解除綁定",
        );
      });
      await act(async () => {
        (findButtonByText(settings, "確認解除綁定").props.onPress as () => void)();
      });
      await flush();

      expect(state.sandboxAccountId).toBeNull();
    } finally {
      await act(async () => {
        settings.unmount();
      });
    }
  });

  it.each(["zh-TW", "en"] as const)(
    "requires confirmation for bind and confirmation + non-empty reason for unbind across both screens (%s)",
    async (locale) => {
      mockState.locale = locale;
      commitDriverLocale(locale, "driver-controls-001");
      const copy =
        locale === "zh-TW"
          ? {
              bind: "綁定帳號",
              confirmBind: "確認綁定",
              unbind: "解除綁定",
              confirmUnbind: "確認解除綁定",
              cancel: "取消",
              reasonRequired: "請先填寫解除綁定原因，再送出確認。",
              onlineStatus: "已綁定．離線",
              presenceOffline: "離線",
            }
          : {
              bind: "Bind account",
              confirmBind: "Confirm bind",
              unbind: "Unbind",
              confirmUnbind: "Confirm unbind",
              cancel: "Cancel",
              reasonRequired: "Please enter a reason before confirming unbind.",
              onlineStatus: "Bound · Offline",
              presenceOffline: "Offline",
            };

      const { state, requests } = setupContractFetchHarness();
      let settings!: Renderer;
      let presence!: Renderer;
      await act(async () => {
        settings = create(<PlatformBinding />) as Renderer;
        presence = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        const postCount = () =>
          requests.filter((r) => r.method === "POST").length;

        // 1) Pressing Bind does NOT fire POST until confirmed; Cancel aborts with 0 POSTs.
        await act(async () => {
          (findButtonByText(settings, copy.bind).props.onPress as () => void)();
        });
        expect(postCount()).toBe(0);
        await act(async () => {
          (findButtonByText(settings, copy.cancel).props.onPress as () => void)();
        });
        expect(postCount()).toBe(0);

        // Confirm Bind on Settings -> bound_offline.
        await act(async () => {
          (findButtonByText(settings, copy.bind).props.onPress as () => void)();
        });
        await act(async () => {
          (
            findButtonByText(settings, copy.confirmBind).props
              .onPress as () => void
          )();
        });
        await flush();
        expect(postCount()).toBe(1);
        expect(visibleTexts(settings)).toContain(copy.onlineStatus);

        await act(async () => {
          vi.advanceTimersByTime(15_000);
        });
        await flush();
        expect(visibleTexts(presence)).toContain(copy.presenceOffline);

        // 2) Unbind opens form with 0 POSTs; blank reason shows validation and sends 0 POSTs.
        await act(async () => {
          (findButtonByText(presence, copy.unbind).props.onPress as () => void)();
        });
        expect(postCount()).toBe(1);

        const blankInput = presence.root.findAll(
          (node) => node.type === "TextInput",
        )[0]!;
        await act(async () => {
          (blankInput.props.onChangeText as (value: string) => void)("   ");
        });
        await act(async () => {
          (
            findButtonByText(presence, copy.confirmUnbind).props
              .onPress as () => void
          )();
        });
        expect(postCount()).toBe(1);
        expect(visibleTexts(presence).join("\n")).toContain(copy.reasonRequired);

        await act(async () => {
          (findButtonByText(presence, copy.cancel).props.onPress as () => void)();
        });
        expect(postCount()).toBe(1);

        // Enter reason & confirm unbind -> succeeds.
        await act(async () => {
          (findButtonByText(presence, copy.unbind).props.onPress as () => void)();
        });
        const filledInput = presence.root.findAll(
          (node) => node.type === "TextInput",
        )[0]!;
        await act(async () => {
          (filledInput.props.onChangeText as (value: string) => void)(
            "End of shift unbind",
          );
        });
        await act(async () => {
          (
            findButtonByText(presence, copy.confirmUnbind).props
              .onPress as () => void
          )();
        });
        await flush();

        expect(postCount()).toBe(2);
        expect(state.sandboxAccountId).toBeNull();
      } finally {
        await act(async () => {
          settings.unmount();
          presence.unmount();
        });
      }
    },
  );
});

describe("Finding 2: driver self-service online/offline on PlatformPresenceScreen, offline lock, and real-platform safety", () => {
  it("supports confirmed go_online <-> go_offline preserving account, syncs Settings, reloads after incident rejection, and keeps real platforms read-only", async () => {
    const { state, requests } = setupContractFetchHarness({
      realPlatforms: [
        {
          platformCode: "uber",
          accountId: "uber-readonly-9988",
          status: "offline",
          bindingState: "bound_offline",
          eligibility: "eligible",
        },
      ],
    });

    let settings!: Renderer;
    let presence!: Renderer;
    await act(async () => {
      settings = create(<PlatformBinding />) as Renderer;
      presence = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      expect(findButtonsByText(presence, "綁定帳號")).toHaveLength(1);
      expect(findButtonsByText(presence, "解除綁定")).toHaveLength(0);
      expect(findButtonsByText(presence, "上線")).toHaveLength(0);
      expect(visibleTexts(presence).join("\n")).toContain("ub••••9988");
      expect(visibleTexts(presence).join("\n")).not.toContain(
        "uber-readonly-9988",
      );

      // Bind sandbox via Settings -> bound_offline.
      await act(async () => {
        (findButtonByText(settings, "綁定帳號").props.onPress as () => void)();
      });
      await act(async () => {
        (findButtonByText(settings, "確認綁定").props.onPress as () => void)();
      });
      await flush();

      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flush();
      expect(findButtonsByText(presence, "上線")).toHaveLength(1);

      // Cancel go_online -> 0 POSTs.
      await act(async () => {
        (findButtonByText(presence, "上線").props.onPress as () => void)();
      });
      await act(async () => {
        (findButtonByText(presence, "取消").props.onPress as () => void)();
      });
      expect(requests.filter((r) => r.url.endsWith("/online"))).toHaveLength(0);

      // Confirm go_online -> bound_online, Settings syncs to 可接單.
      await act(async () => {
        (findButtonByText(presence, "上線").props.onPress as () => void)();
      });
      await act(async () => {
        (
          findButtonByText(presence, "確認切換平台上線").props
            .onPress as () => void
        )();
      });
      await flush();

      expect(state.sandboxOnline).toBe(true);
      expect(visibleTexts(settings)).toContain("可接單");
      expect(findButtonsByText(presence, "下線")).toHaveLength(1);

      // Confirm go_offline -> preserves accountId & transitions to bound_offline.
      await act(async () => {
        (findButtonByText(presence, "下線").props.onPress as () => void)();
      });
      await act(async () => {
        (
          findButtonByText(presence, "確認切換平台下線").props
            .onPress as () => void
        )();
      });
      await flush();

      expect(state.sandboxOnline).toBe(false);
      expect(state.sandboxAccountId).toBe("sandbox-driver-controls-001");
      expect(visibleTexts(settings)).toContain("已綁定．離線");

      // Backend enters incident_hold silently before driver clicks go_online -> reloads & shows INCIDENT_HOLD reason.
      state.incidentHeld = true;
      await act(async () => {
        (findButtonByText(presence, "上線").props.onPress as () => void)();
      });
      await act(async () => {
        (
          findButtonByText(presence, "確認切換平台上線").props
            .onPress as () => void
        )();
      });
      await flush();

      expect(visibleTexts(presence)).toContain("事故暫停中");
      expect(visibleTexts(presence).join("\n")).toContain(
        "目前因事故暫停中，暫時無法切換上線。",
      );
      expect(findButtonsByText(presence, "上線")).toHaveLength(0);
      expect(
        findButtonsByText(presence, "上線", { includeDisabled: true }),
      ).toHaveLength(1);
    } finally {
      await act(async () => {
        settings.unmount();
        presence.unmount();
      });
    }
  });

  it("disables bind/unbind/online/offline actions while offline (contract §6) and re-enables upon reconnect", async () => {
    const { requests } = setupContractFetchHarness();
    let onlineFlag = true;
    const listeners = new Map<string, Set<() => void>>();
    vi.stubGlobal("navigator", {
      get onLine() {
        return onlineFlag;
      },
    });
    vi.stubGlobal("window", {
      addEventListener: (event: string, cb: () => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(cb);
      },
      removeEventListener: (event: string, cb: () => void) => {
        listeners.get(event)?.delete(cb);
      },
    });

    let settings!: Renderer;
    let presence!: Renderer;
    await act(async () => {
      settings = create(<PlatformBinding />) as Renderer;
      presence = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      expect(findButtonsByText(settings, "綁定帳號")).toHaveLength(1);
      expect(findButtonsByText(presence, "綁定帳號")).toHaveLength(1);

      onlineFlag = false;
      await act(async () => {
        for (const cb of listeners.get("offline") ?? []) cb();
      });
      await flush();

      expect(visibleTexts(settings).join("\n")).toContain(
        "目前裝置離線或資料為快取狀態，依規定無法變更平台綁定或上下線。",
      );
      expect(visibleTexts(presence).join("\n")).toContain(
        "目前裝置離線或資料為快取狀態，依規定無法變更平台綁定或上下線。",
      );
      expect(findButtonsByText(settings, "綁定帳號")).toHaveLength(0);
      expect(findButtonsByText(presence, "綁定帳號")).toHaveLength(0);
      expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);

      onlineFlag = true;
      await act(async () => {
        for (const cb of listeners.get("online") ?? []) cb();
      });
      await flush();

      expect(findButtonsByText(settings, "綁定帳號")).toHaveLength(1);
      expect(findButtonsByText(presence, "綁定帳號")).toHaveLength(1);
    } finally {
      await act(async () => {
        settings.unmount();
        presence.unmount();
      });
    }
  });
});

describe("Finding 3: backend-authoritative availableActions, absent adapter, and disabledReasonCode copy", () => {
  it("renders zero bind/unbind/online/offline controls when bindablePlatforms is empty (absent adapter)", async () => {
    setupContractFetchHarness({ withAdapter: false });

    let settings!: Renderer;
    let presence!: Renderer;
    await act(async () => {
      settings = create(<PlatformBinding />) as Renderer;
      presence = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      expect(findButtonsByText(settings, "綁定帳號")).toHaveLength(0);
      expect(findButtonsByText(presence, "綁定帳號")).toHaveLength(0);
      expect(findButtonsByText(presence, "解除綁定")).toHaveLength(0);
    } finally {
      await act(async () => {
        settings.unmount();
        presence.unmount();
      });
    }
  });

  it("respects availableActions:[] and driverSelfServiceBinding:false across unbound & bound states in both screens", async () => {
    for (const boundAccount of [null, "sandbox-locked-01"]) {
      setupContractFetchHarness({
        sandboxAccountId: boundAccount,
        sandboxEpoch: boundAccount ? "epoch-locked" : null,
        stripActions: true,
      });

      let settings!: Renderer;
      let presence!: Renderer;
      await act(async () => {
        settings = create(<PlatformBinding />) as Renderer;
        presence = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        expect(findButtonsByText(settings, "綁定帳號")).toHaveLength(0);
        expect(findButtonsByText(settings, "解除綁定")).toHaveLength(0);
        expect(findButtonsByText(presence, "綁定帳號")).toHaveLength(0);
        expect(findButtonsByText(presence, "解除綁定")).toHaveLength(0);
        expect(findButtonsByText(presence, "上線")).toHaveLength(0);
        expect(findButtonsByText(presence, "下線")).toHaveLength(0);
      } finally {
        await act(async () => {
          settings.unmount();
          presence.unmount();
        });
      }
    }
  });

  it.each(["zh-TW", "en"] as const)(
    "renders disabled go_online button and localized disabledReasonCode copy (%s)",
    async (locale) => {
      mockState.locale = locale;
      commitDriverLocale(locale, "driver-controls-001");
      setupContractFetchHarness({
        sandboxAccountId: "sandbox-leave-01",
        sandboxEpoch: "epoch-leave",
        onLeave: true,
      });

      let presence!: Renderer;
      await act(async () => {
        presence = create(<PlatformPresenceScreen />) as Renderer;
      });
      await flush();

      try {
        const goOnlineLabel = locale === "zh-TW" ? "上線" : "Go online";
        const expectedReason =
          locale === "zh-TW"
            ? "目前請假暫停派單中，暫時無法切換上線。"
            : "Cannot go online while on leave.";
        expect(findButtonsByText(presence, goOnlineLabel)).toHaveLength(0);
        expect(
          findButtonsByText(presence, goOnlineLabel, { includeDisabled: true }),
        ).toHaveLength(1);
        expect(visibleTexts(presence).join("\n")).toContain(expectedReason);
      } finally {
        await act(async () => {
          presence.unmount();
        });
      }
    },
  );
});

describe("Round 12 Finding 3 & 4: busy protection and confirmation revalidation on revoked/disabled actions", () => {
  it("protects busy status when a stale go_online confirmation is clicked before poll and reloads to busy", async () => {
    const { state, requests } = setupContractFetchHarness({
      sandboxAccountId: "sandbox-busy-ui",
      sandboxEpoch: "epoch-busy-1",
      sandboxOnline: false,
    });

    let presence!: Renderer;
    await act(async () => {
      presence = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      await act(async () => {
        (findButtonByText(presence, "上線").props.onPress as () => void)();
      });

      // Backend transitions to busy while confirmation panel is open before next poll
      state.sandboxBusy = true;

      await act(async () => {
        (
          findButtonByText(presence, "確認切換平台上線").props
            .onPress as () => void
        )();
      });
      await flush();

      expect(requests.filter((r) => r.url.endsWith("/online"))).toHaveLength(1);
      expect(state.sandboxBusy).toBe(true);
      expect(state.sandboxOnline).toBe(false);
      expect(findButtonsByText(presence, "上線")).toHaveLength(0);
      expect(
        findButtonsByText(presence, "下線", { includeDisabled: true }),
      ).toHaveLength(1);
      expect(visibleTexts(presence).join("\n")).toContain(
        "目前外部平台行程進行中，暫時無法切換下線。",
      );
    } finally {
      await act(async () => {
        presence.unmount();
      });
    }
  });

  it("cancels/disables open unbind confirmations on both screens when focus GET revokes self-service or write permissions (0 POSTs) and requires fresh confirmation after restore", async () => {
    const { state, requests } = setupContractFetchHarness({
      sandboxAccountId: "sandbox-revoke-01",
      sandboxEpoch: "epoch-revoke-1",
      sandboxOnline: false,
    });

    let settings!: Renderer;
    let presence!: Renderer;
    await act(async () => {
      settings = create(<PlatformBinding />) as Renderer;
      presence = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      const postCount = () => requests.filter((r) => r.method === "POST").length;

      // 1) Open unbind + fill reason, then backend disables selfServiceEnabled -> focus GET
      await act(async () => {
        (findButtonByText(settings, "解除綁定").props.onPress as () => void)();
        (findButtonByText(presence, "解除綁定").props.onPress as () => void)();
      });
      await act(async () => {
        (
          settings.root.findAll((n) => n.type === "TextInput")[0]!.props
            .onChangeText as (v: string) => void
        )("停用前填寫原因");
        (
          presence.root.findAll((n) => n.type === "TextInput")[0]!.props
            .onChangeText as (v: string) => void
        )("停用前填寫原因");
      });

      state.selfServiceEnabled = false;
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();

      expect(findButtonsByText(settings, "確認解除綁定")).toHaveLength(0);
      expect(findButtonsByText(presence, "確認解除綁定")).toHaveLength(0);
      expect(postCount()).toBe(0);

      // 2) Restore -> reopen unbind -> backend strips actions (read-only scope) -> focus GET
      state.selfServiceEnabled = true;
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();

      await act(async () => {
        (findButtonByText(settings, "解除綁定").props.onPress as () => void)();
        (findButtonByText(presence, "解除綁定").props.onPress as () => void)();
      });
      state.stripActions = true;
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();

      expect(findButtonsByText(settings, "確認解除綁定")).toHaveLength(0);
      expect(findButtonsByText(presence, "確認解除綁定")).toHaveLength(0);
      expect(postCount()).toBe(0);

      // 3) Restore permissions -> focus GET -> old form stays closed; driver must re-open & confirm freshly
      state.stripActions = false;
      await act(async () => {
        for (const cb of focusCallbacks) cb();
      });
      await flush();

      expect(findButtonsByText(settings, "確認解除綁定")).toHaveLength(0);
      expect(findButtonsByText(settings, "解除綁定")).toHaveLength(1);
      await act(async () => {
        (findButtonByText(settings, "解除綁定").props.onPress as () => void)();
      });
      await act(async () => {
        (
          settings.root.findAll((n) => n.type === "TextInput")[0]!.props
            .onChangeText as (v: string) => void
        )("恢復後重新確認解綁");
      });
      await act(async () => {
        (findButtonByText(settings, "確認解除綁定").props.onPress as () => void)();
      });
      await flush();

      expect(postCount()).toBe(1);
      expect(state.sandboxAccountId).toBeNull();
    } finally {
      await act(async () => {
        settings.unmount();
        presence.unmount();
      });
    }
  });

  it("cancels open go_online confirmation on 15s poll when incident hold activates (0 POSTs) and requires fresh confirmation after hold is lifted", async () => {
    const { state, requests } = setupContractFetchHarness({
      sandboxAccountId: "sandbox-hold-poll",
      sandboxEpoch: "epoch-hold-1",
      sandboxOnline: false,
    });

    let presence!: Renderer;
    await act(async () => {
      presence = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      await act(async () => {
        (findButtonByText(presence, "上線").props.onPress as () => void)();
      });
      expect(findButtonsByText(presence, "確認切換平台上線")).toHaveLength(1);

      state.incidentHeld = true;
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flush();

      expect(visibleTexts(presence)).toContain("事故暫停中");
      expect(findButtonsByText(presence, "確認切換平台上線")).toHaveLength(0);
      expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);

      // Lift incident hold -> poll refreshes -> old confirmation stays closed, fresh flow succeeds
      state.incidentHeld = false;
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await flush();

      expect(findButtonsByText(presence, "確認切換平台上線")).toHaveLength(0);
      await act(async () => {
        (findButtonByText(presence, "上線").props.onPress as () => void)();
      });
      await act(async () => {
        (findButtonByText(presence, "確認切換平台上線").props.onPress as () => void)();
      });
      await flush();

      expect(state.sandboxOnline).toBe(true);
      expect(requests.filter((r) => r.url.endsWith("/online"))).toHaveLength(1);
    } finally {
      await act(async () => {
        presence.unmount();
      });
    }
  });

  it("Round 13 Finding 1: rejects stale unbind confirmation when backend enters busy before poll, reloads to disabled unbind with m2074 on both screens", async () => {
    for (const target of ["settings", "presence"] as const) {
      const { state, requests } = setupContractFetchHarness({
        sandboxAccountId: "sandbox-busy-unbind-01",
        sandboxEpoch: "epoch-busy-unbind-1",
        sandboxOnline: true,
      });

      let screen!: Renderer;
      await act(async () => {
        screen = create(
          target === "settings" ? <PlatformBinding /> : <PlatformPresenceScreen />,
        ) as Renderer;
      });
      await flush();

      try {
        await act(async () => {
          (findButtonByText(screen, "解除綁定").props.onPress as () => void)();
        });
        await act(async () => {
          (
            screen.root.findAll((n) => n.type === "TextInput")[0]!.props
              .onChangeText as (v: string) => void
          )("行程前想解綁");
        });

        state.sandboxBusy = true;

        await act(async () => {
          (findButtonByText(screen, "確認解除綁定").props.onPress as () => void)();
        });
        await flush();

        expect(requests.filter((r) => r.url.endsWith("/unbind"))).toHaveLength(1);
        expect(state.sandboxAccountId).toBe("sandbox-busy-unbind-01");
        expect(state.sandboxBusy).toBe(true);
        expect(findButtonsByText(screen, "解除綁定")).toHaveLength(0);
        expect(
          findButtonsByText(screen, "解除綁定", { includeDisabled: true }),
        ).toHaveLength(1);
        expect(visibleTexts(screen).join("\n")).toContain(
          "目前外部平台行程進行中，暫時無法解除綁定。",
        );
      } finally {
        await act(async () => {
          screen.unmount();
        });
      }
    }
  });

  it("Round 13 Finding 1b: disables unbind with m2074 on mount when already busy on both screens", async () => {
    setupContractFetchHarness({
      sandboxAccountId: "sandbox-already-busy",
      sandboxEpoch: "epoch-already-busy",
      sandboxOnline: true,
      sandboxBusy: true,
    });

    let settings!: Renderer;
    let presence!: Renderer;
    await act(async () => {
      settings = create(<PlatformBinding />) as Renderer;
      presence = create(<PlatformPresenceScreen />) as Renderer;
    });
    await flush();

    try {
      expect(findButtonsByText(settings, "解除綁定")).toHaveLength(0);
      expect(
        findButtonsByText(settings, "解除綁定", { includeDisabled: true }),
      ).toHaveLength(1);
      expect(visibleTexts(settings).join("\n")).toContain(
        "目前外部平台行程進行中，暫時無法解除綁定。",
      );

      expect(findButtonsByText(presence, "解除綁定")).toHaveLength(0);
      expect(
        findButtonsByText(presence, "解除綁定", { includeDisabled: true }),
      ).toHaveLength(1);
      expect(findButtonsByText(presence, "下線")).toHaveLength(0);
      expect(
        findButtonsByText(presence, "下線", { includeDisabled: true }),
      ).toHaveLength(1);
      expect(visibleTexts(presence).join("\n")).toContain(
        "目前外部平台行程進行中，暫時無法切換下線。",
      );
      expect(visibleTexts(presence).join("\n")).toContain(
        "目前外部平台行程進行中，暫時無法解除綁定。",
      );
    } finally {
      await act(async () => {
        settings.unmount();
        presence.unmount();
      });
    }
  });
});
