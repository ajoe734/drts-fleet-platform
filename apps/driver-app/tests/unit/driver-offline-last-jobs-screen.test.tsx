import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ports = vi.hoisted(() => {
  const requests: Array<{ method: string; args: unknown[] }> = [];
  const overrides = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const methods = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const client = new Proxy(
    {},
    {
      get: (_target, property: string) => {
        if (!methods.has(property))
          methods.set(property, async (...args: unknown[]) => {
            requests.push({ method: property, args });
            const override = overrides.get(property);
            if (override) return override(...args);
            if (property === "isFeatureEnabled") return true;
            if (property.startsWith("list") || property === "getList")
              return [];
            return null;
          });
        return methods.get(property);
      },
    },
  );
  const router = { push: vi.fn(), replace: vi.fn(), canDismiss: () => false };
  const cacheClearHandlers: Array<() => void> = [];
  return {
    requests,
    overrides,
    client,
    router,
    cacheClearHandlers,
    storage: new Map<string, string>(),
    provisioned: true,
    forwardedAccept: vi.fn(),
    forwardedReject: vi.fn(),
  };
});

vi.mock("react-native", () => {
  const primitives = Object.fromEntries(
    [
      "ActivityIndicator",
      "Pressable",
      "ScrollView",
      "Text",
      "View",
      "TouchableOpacity",
      "TextInput",
      "KeyboardAvoidingView",
    ].map((name) => [name, name]),
  );
  return {
    ...primitives,
    Platform: {
      OS: "ios",
      select: (value: Record<string, unknown>) => value.ios ?? value.default,
    },
    StyleSheet: {
      create: <T,>(value: T) => value,
      absoluteFillObject: {},
      hairlineWidth: 1,
    },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Animated: {
      Value: class {
        setValue() {}
        interpolate() {
          return 0;
        }
      },
      View: "AnimatedView",
      timing: () => ({ start: vi.fn() }),
      sequence: () => ({ start: vi.fn() }),
      spring: () => ({ start: vi.fn() }),
    },
  };
});
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("expo-router", () => ({
  Redirect: "Redirect",
  useRouter: () => ports.router,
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
vi.mock("expo-constants", () => ({
  default: {
    expoConfig: { extra: { driverActorId: "driver-offline-jobs-001" } },
  },
}));
// The stored completion goes through the real client code.
vi.mock("@/lib/api-client", async (importOriginal) => ({
  settlePendingDriverTaskCompletion: (
    await importOriginal<typeof import("../../lib/api-client")>()
  ).settlePendingDriverTaskCompletion,
  getDriverClient: () => ports.client,
  isDriverIdentityHydrated: () => true,
  isDriverIdentityProvisioned: () => ports.provisioned,
  initializeDriverIdentity: async () => null,
  getDriverIdentityIssue: () => null,
  registerProtectedCacheClearHandler: (handler: () => void) => {
    ports.cacheClearHandlers.push(handler);
    return () => {
      const index = ports.cacheClearHandlers.indexOf(handler);
      if (index >= 0) ports.cacheClearHandlers.splice(index, 1);
    };
  },
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  getPendingDriverTaskCompletion: (
    await importOriginal<typeof import("../../lib/api-client")>()
  ).getPendingDriverTaskCompletion,
  acceptForwardedDriverOffer: ports.forwardedAccept,
  rejectForwardedDriverOffer: ports.forwardedReject,
}));

import Jobs from "../../app/jobs";
import {
  resetDriverLocale,
  setDriverLocaleOwner,
} from "../../lib/driver-locale";
import {
  __resetDriverJobsCacheForTests,
  DRIVER_JOBS_CACHE_STALE_AFTER_MS,
  getDriverJobsSnapshot,
  setDriverJobsCacheSession,
} from "../../lib/driver-jobs-cache";

interface MountedNode {
  type: React.ElementType | string;
  props: Record<string, unknown>;
  children: Array<MountedNode | string | number>;
  findAll(predicate: (node: MountedNode) => boolean): MountedNode[];
  findAllByType(type: React.ElementType): MountedNode[];
}
interface MountedRenderer {
  root: MountedNode;
  toJSON(): unknown;
  unmount(): void;
}
function assertMountedRenderer(
  value: unknown,
): asserts value is MountedRenderer {
  if (
    !value ||
    typeof value !== "object" ||
    !("root" in value) ||
    !("toJSON" in value)
  )
    throw new Error("Expected a real mounted React test renderer");
}
const mounted: MountedRenderer[] = [];
async function flush() {
  await act(async () => {
    for (let index = 0; index < 12; index++) await Promise.resolve();
  });
}
async function mount() {
  let renderer!: MountedRenderer;
  await act(async () => {
    const created = create(<Jobs />);
    assertMountedRenderer(created);
    renderer = created;
  });
  mounted.push(renderer);
  await flush();
  return renderer;
}
function visible(renderer: MountedRenderer) {
  return JSON.stringify(renderer.toJSON());
}
function buttonText(node: MountedNode): string {
  return node
    .findAllByType("Text" as React.ElementType)
    .map((text) =>
      text.children.filter((child) => typeof child === "string").join(""),
    )
    .join(" ");
}
function findButton(renderer: MountedRenderer, label: string) {
  return renderer.root.findAll(
    (node) =>
      (node.type === "Pressable" || node.type === "TouchableOpacity") &&
      typeof node.props.onPress === "function" &&
      buttonText(node).includes(label),
  )[0];
}
async function press(renderer: MountedRenderer, label: string) {
  const button = findButton(renderer, label);
  expect(button, label).toBeDefined();
  await act(async () => {
    const handler = button!.props.onPress;
    if (typeof handler !== "function")
      throw new Error("Missing action handler");
    await handler();
  });
  await flush();
}

const FORWARDED_TASK = {
  taskId: "forwarded-task-001",
  orderId: "forwarded-order-001",
  orderDomain: "forwarded",
  sourcePlatform: "uber",
  platformDisplayName: "Uber",
  externalOrderId: "ext-001",
  nativeStatus: null,
  localStatus: "pending_acceptance",
  driverActionState: "action_required",
  allowedActions: ["accept", "reject"],
  availableActions: [
    { action: "accept", enabled: true, riskLevel: "low" as const },
    {
      action: "reject",
      enabled: true,
      riskLevel: "medium" as const,
      requiresReason: false,
    },
  ],
  routeLocked: true,
  fareAuthority: "external_platform",
  settlementAuthority: "external_platform",
  driverPayoutAuthority: "external_platform",
  requiresManualFallback: false,
  requiresReauth: false,
  syncIssueSummary: null,
  blockingReason: null,
  pickupSummary: "台北車站",
  dropoffSummary: "松山機場",
  orderSummary: {
    orderId: "forwarded-order-001",
    serviceBucket: "point_to_point",
    serviceProductCode: "standard",
    businessDispatchSubtype: null,
    dispatchSemantics: null,
    fixedPrice: false,
    quotedFare: { currency: "TWD", amountMinor: 30000 },
    serviceSelection: null,
  },
  deadlineAt: null,
  updatedAt: "2026-12-09T00:00:00.000Z",
};

beforeEach(() => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    value: true,
    writable: true,
    configurable: true,
  });
  ports.requests.length = 0;
  ports.overrides.clear();
  ports.cacheClearHandlers.length = 0;
  ports.forwardedAccept.mockReset();
  ports.forwardedAccept.mockResolvedValue({
    outcome: "confirmed_by_platform",
    driverMessage: null,
  });
  ports.forwardedReject.mockReset();
  ports.provisioned = true;
  ports.storage.clear();
  __resetDriverJobsCacheForTests();
  setDriverJobsCacheSession("driver-offline-jobs-001");
  resetDriverLocale();
  setDriverLocaleOwner("driver-offline-jobs-001");
});

afterEach(async () => {
  await act(async () => {
    for (const renderer of mounted.splice(0)) renderer.unmount();
  });
  vi.useRealTimers();
});

describe("driver jobs screen keeps the last list while offline", () => {
  it("clears the list on a failed read when nothing has ever loaded successfully (pre-fix gap)", async () => {
    ports.overrides.set("listUnifiedDriverTasks", async () => {
      throw new Error("network down");
    });
    ports.overrides.set("listDriverTasks", async () => {
      throw new Error("network down");
    });

    const renderer = await mount();

    expect(visible(renderer)).not.toContain(FORWARDED_TASK.taskId);
    expect(findButton(renderer, "接受平台訂單")).toBeUndefined();
  });

  it("keeps showing the last successfully fetched task, with a timestamped offline banner, once a later read fails", async () => {
    ports.overrides.set("listUnifiedDriverTasks", async () => [
      structuredClone(FORWARDED_TASK),
    ]);
    const renderer = await mount();

    expect(visible(renderer)).toContain(FORWARDED_TASK.taskId);
    expect(visible(renderer)).not.toContain("離線");

    ports.overrides.set("listUnifiedDriverTasks", async () => {
      throw new Error("network down");
    });
    ports.overrides.set("listDriverTasks", async () => {
      throw new Error("network down");
    });
    await press(renderer, "同步");

    expect(visible(renderer)).toContain(FORWARDED_TASK.taskId);
    expect(visible(renderer)).toContain("目前離線");
    expect(visible(renderer)).toContain("2026-12-09 00:00");

    // Binding §6 & Amendment §3.4: cached snapshot (<5 min included) is read-only;
    // accept/reject remain paused until a fresh online authorization succeeds.
    expect(findButton(renderer, "接受平台訂單")).toBeUndefined();
    expect(ports.forwardedAccept).not.toHaveBeenCalled();

    ports.overrides.set("listUnifiedDriverTasks", async () => [
      structuredClone(FORWARDED_TASK),
    ]);
    await press(renderer, "同步");
    expect(visible(renderer)).not.toContain("目前離線");
    const restoredAccept = findButton(renderer, "接受平台訂單");
    expect(restoredAccept).toBeDefined();
    expect(restoredAccept!.props.disabled).not.toBe(true);
  });

  it("blocks accepting/rejecting a forwarded offer once the cached list is older than 5 minutes, and resumes once a fresh read succeeds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T00:00:00.000Z"));

    ports.overrides.set("listUnifiedDriverTasks", async () => [
      structuredClone(FORWARDED_TASK),
    ]);
    const renderer = await mount();
    expect(visible(renderer)).toContain(FORWARDED_TASK.taskId);

    ports.overrides.set("listUnifiedDriverTasks", async () => {
      throw new Error("network down");
    });
    ports.overrides.set("listDriverTasks", async () => {
      throw new Error("network down");
    });

    vi.setSystemTime(
      new Date(
        Date.parse("2026-12-09T00:00:00.000Z") +
          DRIVER_JOBS_CACHE_STALE_AFTER_MS +
          1,
      ),
    );
    await press(renderer, "同步");

    expect(visible(renderer)).toContain(FORWARDED_TASK.taskId);
    expect(visible(renderer)).toContain("快取已逾期");
    expect(findButton(renderer, "接受平台訂單")).toBeUndefined();
    expect(visible(renderer)).toContain("已過期，暫停接單");
    expect(ports.forwardedAccept).not.toHaveBeenCalled();

    ports.overrides.set("listUnifiedDriverTasks", async () => [
      structuredClone(FORWARDED_TASK),
    ]);
    await press(renderer, "同步");

    expect(visible(renderer)).not.toContain("快取已逾期");
    expect(visible(renderer)).not.toContain("目前離線");
    const acceptButton = findButton(renderer, "接受平台訂單");
    expect(acceptButton).toBeDefined();
    await act(async () => {
      await (acceptButton!.props.onPress as () => Promise<void>)();
    });
    await flush();
    expect(ports.forwardedAccept).toHaveBeenCalledWith(FORWARDED_TASK.taskId);
  });

  it("drops the cached snapshot and stops showing it once the protected cache is cleared (logout)", async () => {
    ports.overrides.set("listUnifiedDriverTasks", async () => [
      structuredClone(FORWARDED_TASK),
    ]);
    const renderer = await mount();
    expect(visible(renderer)).toContain(FORWARDED_TASK.taskId);

    ports.overrides.set("listUnifiedDriverTasks", async () => {
      throw new Error("network down");
    });
    ports.overrides.set("listDriverTasks", async () => {
      throw new Error("network down");
    });
    await press(renderer, "同步");
    expect(visible(renderer)).toContain("目前離線");
    expect(getDriverJobsSnapshot()).not.toBeNull();

    expect(ports.cacheClearHandlers.length).toBeGreaterThan(0);
    await act(async () => {
      for (const handler of ports.cacheClearHandlers) handler();
    });
    await flush();

    expect(getDriverJobsSnapshot()).toBeNull();
    expect(visible(renderer)).not.toContain(FORWARDED_TASK.taskId);
    expect(visible(renderer)).not.toContain("目前離線");
  });

  it.each([
    ["missing availableActions", undefined],
    [
      "disabled accept action descriptor",
      [
        {
          action: "accept" as const,
          enabled: false,
          riskLevel: "low" as const,
          disabledReasonCode: "MATCHING_SUPPRESSED",
        },
        {
          action: "reject" as const,
          enabled: true,
          riskLevel: "medium" as const,
          requiresReason: false,
        },
      ],
    ],
  ] as const)(
    "does not display or send forwarded accept when backend has %s despite legacy allowedActions",
    async (_label, availableActions) => {
      const taskWithoutAccept = {
        ...structuredClone(FORWARDED_TASK),
        allowedActions: ["accept", "reject"],
        availableActions,
      };
      ports.overrides.set("listUnifiedDriverTasks", async () => [
        taskWithoutAccept,
      ]);

      const renderer = await mount();

      expect(visible(renderer)).toContain(FORWARDED_TASK.taskId);
      expect(findButton(renderer, "接受平台訂單")).toBeUndefined();
      expect(ports.forwardedAccept).not.toHaveBeenCalled();
    },
  );
});

describe("driver jobs screen settles a stored completion from the latest list", () => {
  const PENDING_KEY = "drts.driver.pendingTaskCompletion";
  const QUEUED = "完單資料等待上傳";
  const pending = {
    taskId: "owned-task-001",
    requestId: "driver-task-complete-001",
    driverId: "driver-offline-jobs-001",
    command: {
      completedAt: "2026-12-09T00:00:00.000Z",
      actualDistanceKm: 1,
      actualDurationSec: 60,
    },
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
  const liveRefresh = {
    generatedAt: "2026-12-09T00:00:01.000Z",
    staleAfterMs: 15_000,
    dataFreshness: "fresh",
    source: "live",
  };
  const ownedView = (fields: Record<string, unknown> = {}) => ({
    ...structuredClone(FORWARDED_TASK),
    taskId: "owned-task-001",
    orderId: "owned-order-001",
    orderDomain: "owned",
    sourcePlatform: "drts",
    platformDisplayName: "DRTS",
    externalOrderId: null,
    localStatus: "completed",
    driverActionState: "completed",
    allowedActions: [],
    availableActions: [],
    ...fields,
  });
  const ownedRecord = (fields: Record<string, unknown> = {}) => ({
    taskId: "owned-task-001",
    orderId: "owned-order-001",
    driverId: "driver-offline-jobs-001",
    vehicleId: "veh-1",
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    status: "completed",
    completedAt: "2026-12-09T00:00:00.000Z",
    ...fields,
  });
  const store = (value: unknown = pending) =>
    ports.storage.set(PENDING_KEY, JSON.stringify(value));
  const stored = () => {
    const raw = ports.storage.get(PENDING_KEY);
    return raw ? JSON.parse(raw) : null;
  };
  const answerWith = (
    items: unknown[],
    refresh: Record<string, unknown> = liveRefresh,
  ) =>
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => ({
      items,
      refresh,
    }));
  const failReads = (...methods: string[]) => {
    for (const method of methods) {
      ports.overrides.set(method, async () => {
        throw new Error("network down");
      });
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T00:00:02.000Z"));
  });

  it("shows the upload notice until a list read shows the trip completed", async () => {
    store();
    answerWith([ownedView({ localStatus: "on_trip" })]);
    const renderer = await mount();
    expect(visible(renderer)).toContain(QUEUED);
    expect(stored()).toEqual(pending);

    // The list stays open. Its next scheduled read settles the completion.
    answerWith([ownedView()]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await flush();

    expect(visible(renderer)).toContain("owned-task-001");
    expect(visible(renderer)).not.toContain(QUEUED);
    expect(stored()).toBeNull();
    expect(ports.requests.map((request) => request.method)).not.toContain(
      "completeTask",
    );
  });

  it.each([
    ["the task is missing", [], liveRefresh],
    [
      "only another task is completed",
      [
        ownedView({ localStatus: "on_trip" }),
        ownedView({ taskId: "owned-task-002" }),
      ],
      liveRefresh,
    ],
    [
      "the task waits for proof",
      [ownedView({ localStatus: "proof_pending" })],
      liveRefresh,
    ],
    [
      "the completed task is a platform order",
      [ownedView({ orderDomain: "forwarded" })],
      liveRefresh,
    ],
    [
      "the server answered from a cache",
      [ownedView()],
      { ...liveRefresh, source: "cache" },
    ],
    [
      "the server marks the list stale",
      [ownedView()],
      { ...liveRefresh, dataFreshness: "stale" },
    ],
  ])("keeps it when %s", async (_reason, items, refresh) => {
    store();
    answerWith(items, refresh);
    await mount();
    expect(stored()).toEqual(pending);

    answerWith([ownedView()]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await flush();
    expect(stored()).toBeNull();
  });

  it("does not take the saved offline list as proof", async () => {
    answerWith([ownedView()]);
    const renderer = await mount();
    store();
    failReads("listUnifiedDriverTasksWithMeta", "listDriverTasksWithMeta");
    await press(renderer, "同步");

    expect(visible(renderer)).toContain("目前離線");
    expect(visible(renderer)).toContain("owned-task-001");
    expect(stored()).toEqual(pending);

    answerWith([ownedView()]);
    await press(renderer, "同步");
    expect(stored()).toBeNull();
    expect(visible(renderer)).not.toContain(QUEUED);
  });

  it.each([
    ["the signed-in driver", {}, null],
    ["another driver", { driverId: "driver-002" }, pending],
  ])(
    "reads the fallback task list for %s",
    async (_owner, fields, remaining) => {
      store();
      failReads("listUnifiedDriverTasksWithMeta");
      ports.overrides.set("listDriverTasksWithMeta", async () => ({
        items: [ownedRecord(fields)],
        refresh: liveRefresh,
      }));
      await mount();
      expect(stored()).toEqual(remaining);
    },
  );

  it("keeps a newer completion stored while the list was being read", async () => {
    const newer = { ...pending, requestId: "driver-task-complete-002" };
    store();
    ports.overrides.set("listUnifiedDriverTasksWithMeta", async () => {
      store(newer);
      return { items: [ownedView()], refresh: liveRefresh };
    });
    const renderer = await mount();
    expect(stored()).toEqual(newer);
    expect(visible(renderer)).toContain(QUEUED);

    answerWith([ownedView()]);
    await press(renderer, "同步");
    expect(stored()).toBeNull();
    expect(visible(renderer)).not.toContain(QUEUED);
  });
});
