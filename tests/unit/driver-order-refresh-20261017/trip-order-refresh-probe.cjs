/* eslint-disable @typescript-eslint/no-require-imports -- The isolated CommonJS loader executes actual Driver TS/TSX modules with their own alias and React instance. */
/* Task-local Node loader isolates Driver's @ alias from root Tenant tests.
 * Only native/location/router/storage/network boundaries are fixtures.
 * Trip, Canvas Field/Input/Btn, parser, proof, workflow, replay hook, client and SDK are real. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const root = path.resolve(__dirname, "../../..");
const app = path.join(root, "apps/driver-app");
const appRequire = Module.createRequire(path.join(app, "package.json"));
const React = appRequire("react");
const JSXRuntime = appRequire("react/jsx-runtime");
const { act, create } = appRequire("react-test-renderer");
const ts = require("typescript");
const [scenario] = process.argv.slice(2);
const automatic = scenario.startsWith("auto-");
const intervals = new Map();
if (automatic) {
  globalThis.setInterval = (callback, milliseconds, ...args) => {
    const handle = {};
    intervals.set(handle, { callback, milliseconds, args });
    return handle;
  };
  globalThis.clearInterval = (handle) => intervals.delete(handle);
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
process.env.EXPO_PUBLIC_API_URL = "https://example.invalid";
process.env.EXPO_PUBLIC_DRIVER_ID = "fixture-driver";
if (scenario === "auto-identity-window")
  delete process.env.EXPO_PUBLIC_DRIVER_ID;
const store = new Map();
if (scenario === "auto-identity-window")
  store.set(
    "drts.driver.session",
    JSON.stringify({
      driverId: "fixture-driver",
      deviceId: "fixture-device",
      accessToken: "fixture-session",
      refreshToken: "fixture-refresh",
    }),
  );
let releaseSessionDelete;
let heartbeatStops = 0;
const pendingKey = "drts.driver.pendingTaskCompletion";
let storageFail = false;
const alerts = [];
const native = Object.fromEntries(
  [
    "View",
    "Text",
    "TextInput",
    "Pressable",
    "ScrollView",
    "KeyboardAvoidingView",
    "ActivityIndicator",
    "Image",
  ].map((name) => [name, name]),
);
native.Modal = (props) =>
  props.visible ? React.createElement("Modal", props, props.children) : null;
Object.assign(native, {
  Platform: {
    OS: scenario.startsWith("web-") ? "web" : "ios",
    select: (choices) => choices.ios ?? choices.default,
  },
  StyleSheet: {
    create: (value) => value,
    absoluteFillObject: {},
    hairlineWidth: 1,
  },
  Alert: { alert: (...args) => alerts.push(args) },
  Linking: { canOpenURL: async () => true, openURL: async () => {} },
});
const secure = {
  getItemAsync: async (key) => store.get(key) ?? null,
  setItemAsync: async (key, value) => {
    if (storageFail && key === pendingKey)
      throw new Error("fixture storage unavailable");
    assert.equal(typeof value, "string");
    store.set(key, value);
  },
  deleteItemAsync: async (key) => {
    if (scenario === "auto-identity-window" && key === "drts.driver.session") {
      await new Promise((resolve) => {
        releaseSessionDelete = resolve;
      });
    }
    store.delete(key);
  },
};
const tracking = {
  syncDriverLocationHeartbeat: async () => ({
    status: scenario === "tracking" ? "error" : "active",
    message: null,
    latestUpdate: null,
  }),
  stopDriverLocationHeartbeat: async () => {
    heartbeatStops++;
  },
  subscribeToDriverLocationUpdates: () => () => {},
  getLatestDriverLocationUpdate: () => null,
};
const compile = (m, filename, source) =>
  m._compile(
    ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText,
    filename,
  );
for (const ext of [".ts", ".tsx"])
  Module._extensions[ext] = (m, filename) =>
    compile(m, filename, fs.readFileSync(filename, "utf8"));
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "react") return React;
  if (request === "react/jsx-runtime") return JSXRuntime;
  if (request === "react-native") return native;
  if (request === "@expo/vector-icons") return { Ionicons: "Ionicons" };
  if (request === "react-native-safe-area-context")
    return {
      useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
    };
  if (request === "expo-router")
    return {
      Redirect: "Redirect",
      useRouter: () => ({ replace: () => {} }),
      useLocalSearchParams: () => ({}),
    };
  if (request === "expo-image-picker") return {};
  if (request === "expo-constants")
    return { default: { expoConfig: { extra: {} } } };
  if (request === "expo-secure-store") return secure;
  if (request === "react-native-maps")
    return {
      __esModule: true,
      default: "MapView",
      Marker: "Marker",
      PROVIDER_GOOGLE: "google",
    };
  if (request === "@/lib/driver-location-heartbeat") return tracking;
  if (request === "@/lib/driver-tracking-recovery")
    return {
      subscribeTrackingDiagnostic: () => () => {},
      formatTrackingGapNotice: () => "",
    };
  if (request.startsWith("@/")) request = path.join(app, request.slice(2));
  if (request === "@drts/contracts")
    request = path.join(root, "packages/contracts/src/index.ts");
  if (request === "@drts/api-client")
    request = path.join(root, "packages/api-client/src/index.ts");
  if (request === "@drts/ui-tokens")
    request = path.join(root, "packages/ui-tokens/src/index.ts");
  if (request === "@drts/ui-web/canvas-tokens")
    request = path.join(root, "packages/ui-web/src/canvas-tokens.ts");
  return originalLoad.call(this, request, parent, isMain);
};

let task = {
  taskId: "owned-task-1",
  orderId: "same-order-1",
  driverId: "fixture-driver",
  vehicleId: "fixture-vehicle",
  sourcePlatform: scenario === "forwarded" ? "fixture-platform" : null,
  status: scenario === "accepted" ? "accepted" : "pending_acceptance",
  routeProvided: false,
  waypoints: [],
};
let order = {
  orderId: task.orderId,
  pickup: { address: "fixture pickup", lat: 25.0142, lng: 121.4636 },
  dropoff: { address: "fixture dropoff", lat: 25.012, lng: 121.4654 },
  proofRequirements: {
    minPhotoCount: 0,
    signoffRequired: false,
    expenseProofRequired: false,
  },
  passenger: { name: "fixture", phone: "0000000000" },
};
function advanceRoute(revision) {
  const oldPickup = { sequence: 0, label: "Pickup", ...order.pickup };
  const middle = {
    sequence: 1,
    label: "Stop",
    address: "fixture stop",
    lat: 25.013,
    lng: 121.464,
  };
  const dropoff = { sequence: 2, label: "Dropoff", ...order.dropoff };
  const histories = task.routeHistory ?? [
    { revision: 1, waypoints: [oldPickup, middle, dropoff] },
  ];
  while (histories.length < revision) {
    const next = histories.length + 1;
    histories.push({
      revision: next,
      waypoints: [
        {
          ...oldPickup,
          address: `updated pickup ${next}`,
          lat: 25.0142 + next / 10000,
        },
        middle,
        {
          ...dropoff,
          address: `updated dropoff ${next}`,
          lng: 121.4654 + next / 10000,
        },
      ],
    });
  }
  const current = histories.at(-1).waypoints;
  order = {
    ...order,
    orderDomain: "owned",
    businessDispatchSubtype: "travel_agency_transfer",
    routeRevision: revision,
    routeHistory: structuredClone(histories),
    pickup: { ...current[0] },
    dropoff: { ...current[2] },
    partnerBookingDetails: {
      subtype: "travel_agency_transfer",
      routeStops: [{ ...middle }],
    },
  };
  task = {
    ...task,
    status: scenario === "auto-action" ? "pending_acceptance" : "on_trip",
    routeProvided: true,
    routeRevision: revision,
    routeHistory: histories,
    acceptedAt: "2026-11-14T00:00:00Z",
    startedAt: "2026-11-14T00:01:00Z",
    waypoints: current.map((point, index) => ({
      ...point,
      ...(index === 0 && scenario !== "auto-action"
        ? histories[0].waypoints[0]
        : {}),
      routeRevision: index === 0 && scenario !== "auto-action" ? 1 : revision,
      arrivedAt:
        index === 0 && scenario !== "auto-action"
          ? "2026-11-14T00:00:10Z"
          : null,
      departedAt:
        index === 0 && scenario !== "auto-action"
          ? "2026-11-14T00:01:00Z"
          : null,
    })),
  };
}
if (automatic) advanceRoute(1);
if (scenario === "auto-forwarded-result") {
  task = {
    ...task,
    sourcePlatform: "fixture-platform",
    status: "pending_acceptance",
    acceptedAt: null,
    routeProvided: false,
    waypoints: [],
  };
  order = {
    ...order,
    businessDispatchSubtype: "enterprise",
    partnerBookingDetails: null,
  };
}
if (scenario === "auto-inflight-complete") {
  task = {
    ...task,
    status: "proof_pending",
    waypoints: task.waypoints.map((point, index) => ({
      ...point,
      arrivedAt: "2026-11-14T00:01:00Z",
      departedAt:
        index === task.waypoints.length - 1 ? null : "2026-11-14T00:01:01Z",
    })),
  };
}
const response = (data, status = 200) =>
  new Response(JSON.stringify({ data, meta: {} }), { status });
let orderReadStatus = 200;
let orderReads = 0;
let taskReads = 0;
let taskReadStatus = 200;
let pauseNextTask = false;
const pendingTaskResponses = [];
let releaseAccept;
let releaseComplete;
const submittedVisits = [];
let missingTasks = false;
globalThis.fetch = async (url, options) => {
  assert.equal(
    new URL(url).origin,
    "https://example.invalid",
    "no real network allowed",
  );
  const pathname = new URL(url).pathname;
  if (pathname === "/api/driver/tasks") {
    taskReads++;
    const snapshot = structuredClone(task);
    if (taskReadStatus === -1) throw new TypeError("fixture network down");
    if (missingTasks) return response([]);
    if (pauseNextTask) {
      pauseNextTask = false;
      return new Promise((resolve) =>
        pendingTaskResponses.push(() => resolve(response([snapshot]))),
      );
    }
    if (taskReadStatus !== 200)
      return response(
        {
          error: {
            code: "FIXTURE_TASK_REFRESH_FAILED",
            message: "fixture task refresh unavailable",
          },
        },
        taskReadStatus,
      );
    return response([snapshot]);
  }
  if (
    (scenario === "auto-route" || scenario === "auto-route-pair") &&
    [
      "/api/driver/tasks/owned-task-1/arrived_pickup",
      "/api/driver/tasks/owned-task-1/depart",
    ].includes(pathname)
  ) {
    const command = JSON.parse(options.body);
    const sequence = command.waypointSequence;
    assert.equal(options.method, "POST");
    assert.ok(sequence === 1 || sequence === 2);
    const action = pathname.endsWith("/depart") ? "depart" : "arrived";
    if (sequence === 2) {
      assert.equal(task.waypoints[sequence].address, "updated dropoff 2");
      assert.equal(task.waypoints[sequence].routeRevision, 2);
    }
    submittedVisits.push({ action, sequence });
    task = {
      ...task,
      waypoints: task.waypoints.map((point) =>
        point.sequence === sequence
          ? {
              ...point,
              [action === "depart" ? "departedAt" : "arrivedAt"]:
                action === "depart" ? command.departedAt : command.arrivedAt,
            }
          : point,
      ),
    };
    return response(task);
  }
  if (pathname === "/api/driver/forwarded-orders/owned-task-1/accept") {
    taskReadStatus = 503;
    return response({
      action: "accept",
      outcome: "accept_pending",
      driverMessage: "fixture pending A message",
    });
  }
  if (pathname === "/api/driver/tasks/owned-task-1/complete") {
    return new Promise((resolve) => {
      releaseComplete = () =>
        resolve(
          response({
            taskId: "owned-task-1",
            orderId: "same-order-1",
            status: "completed",
          }),
        );
    });
  }
  if (pathname === "/api/driver/tasks/owned-task-1/accept") {
    return new Promise((resolve) => {
      releaseAccept = () => {
        task = { ...task, status: "accepted" };
        resolve(response(task));
      };
    });
  }
  if (pathname === "/api/driver/task-views")
    return response(
      scenario === "legacy"
        ? []
        : [
            {
              taskId: task.taskId,
              orderId: task.orderId,
              orderDomain: task.sourcePlatform ? "forwarded" : "owned",
              sourcePlatform: task.sourcePlatform ?? "drts",
              localStatus: task.status,
              driverActionState: "action_required",
              allowedActions:
                scenario === "not-allowed" ? ["accept"] : ["accept", "reject"],
              ...(scenario === "auto-forwarded-result"
                ? {
                    availableActions: [
                      { action: "accept", enabled: true, riskLevel: "low" },
                      { action: "reject", enabled: true, riskLevel: "medium" },
                    ],
                  }
                : {}),
              routeLocked: false,
              fareAuthority: "drts",
              settlementAuthority: "drts",
              driverPayoutAuthority: "drts",
              requiresManualFallback: false,
              requiresReauth: false,
            },
          ],
    );
  if (pathname === "/api/platform-presence") return response({ presences: [] });
  if (
    (options?.method ?? "GET") === "GET" &&
    pathname === "/api/shift-attendance/shifts"
  )
    return response({ items: [] });
  if (
    pathname.startsWith("/api/orders/") ||
    /^\/api\/driver\/tasks\/[^/]+\/order$/.test(pathname)
  ) {
    orderReads++;
    if (orderReadStatus !== 200)
      return new Response(
        JSON.stringify({
          error: {
            code: "FIXTURE_REFRESH_FAILED",
            message: "fixture order refresh unavailable",
            retryable: orderReadStatus !== 403,
          },
        }),
        { status: orderReadStatus },
      );
    return response(order);
  }
  throw new Error("unhandled fixture request " + pathname);
};
const flatten = (n) =>
  typeof n === "string" ? n : (n.children ?? []).map(flatten).join("");
const find = (r, label) =>
  r.root.findAll((n) => n.type === "Pressable" && flatten(n) === label);
const button = (r, label) => {
  const rows = find(r, label);
  assert.equal(rows.length, 1, "expected one " + label);
  return rows[0];
};
async function press(r, label) {
  const b = button(r, label);
  assert.equal(b.props.disabled, false);
  await act(async () => {
    b.props.onPress();
  });
}
// Owned completion now opens a confirm modal before submitting.
async function pressComplete(r) {
  await press(r, "完成行程");
  const confirm = button(r, "確認完成");
  assert.equal(confirm.props.disabled, false);
  await act(async () => {
    confirm.props.onPress();
  });
}
async function tick() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
(async () => {
  const api = require(path.join(app, "lib/api-client.ts"));
  await api.initializeDriverIdentity();
  let observedCacheClears = 0;
  const unregisterClearObserver = api.registerProtectedCacheClearHandler(() => {
    observedCacheClears++;
  });
  const Trip = require(path.join(app, "app/trip.tsx")).default;
  let r;
  let unmounted = false;
  const settle = async () => {
    for (let i = 0; i < 12; i++) await tick();
  };
  await act(async () => {
    r = create(React.createElement(Trip));
    await settle();
  });
  const text = () =>
    r.root
      .findAll((n) => n.type === "Text")
      .map(flatten)
      .join("\n");
  try {
    if (automatic) {
      const poll = () => {
        const rows = [...intervals.values()].filter(
          (value) => value.milliseconds === 3_000,
        );
        assert.equal(
          rows.length,
          1,
          "mounted provisioned trip must register exactly one normal3s refresh",
        );
        return rows[0];
      };
      const trigger = async (timer = poll()) => {
        await act(async () => {
          timer.callback(...timer.args);
          await settle();
        });
      };
      const MapComponent = require(
        path.join(app, "components/driver-trip-map.tsx"),
      ).default;
      const map = () => r.root.findByType(MapComponent).props;
      const assertRoute = (revision) => {
        const props = map();
        assert.equal(props.task.taskId, "owned-task-1");
        assert.equal(props.task.orderId, props.order.orderId);
        assert.equal(props.order.orderId, "same-order-1");
        assert.equal(props.order.routeRevision, revision);
        assert.equal(
          props.task.routeRevision,
          revision,
          "full latest task metadata reaches actual map consumer",
        );
        assert.equal(props.task.routeHistory.length, revision);
        assert.equal(props.task.waypoints[0].routeRevision, 1);
        assert.equal(
          props.task.waypoints[0].address,
          "fixture pickup",
          "visited pickup remains bound to immutable old geometry",
        );
        const expected =
          revision === 1 ? "fixture dropoff" : `updated dropoff ${revision}`;
        assert.equal(props.order.dropoff.address, expected);
        assert.equal(props.task.waypoints[2].address, expected);
        assert.ok(
          text().includes(expected),
          "real Trip UI renders the newly read route",
        );
        const model = require(
          path.join(app, "lib/driver-navigation.ts"),
        ).buildDriverTripNavigationModel(props);
        assert.equal(
          model.waypointProgress.unavailable,
          false,
          "latest full history and order must reconcile through actual navigation reader",
        );
        if (scenario !== "auto-action" && scenario !== "auto-inflight-complete")
          assert.equal(model.waypointProgress.next.sequence, 1);
      };
      poll();
      if (scenario !== "auto-forwarded-result") assertRoute(1);
      if (scenario === "auto-forwarded-result") {
        await press(r, "接受平台訂單");
        assert.equal(
          taskReadStatus,
          503,
          "normal immediate post-action read failed, preserving its pending outcome until canonical refresh",
        );
        taskReadStatus = 200;
        task = {
          ...task,
          status: "accepted",
          acceptedAt: "2026-11-14T00:01:00Z",
        };
        await trigger();
        assert.equal(map().task.status, "accepted");
        assert.equal(
          find(r, "前往接送點").length,
          1,
          "background canonical confirmation replaces the old accept_pending outcome",
        );
        assert.ok(
          !text().includes("fixture pending A message"),
          "old forwarded action message is retired by successful normal read",
        );
        task = {
          ...task,
          taskId: "replacement-task",
          orderId: "replacement-order",
          status: "pending_acceptance",
          acceptedAt: null,
        };
        order = { ...order, orderId: task.orderId };
        await trigger();
        assert.equal(map().task.taskId, "replacement-task");
        assert.equal(
          button(r, "接受平台訂單").props.disabled,
          false,
          "A outcome cannot hide normal accept controls on next default task B",
        );
      } else if (scenario === "auto-inflight-complete") {
        const originalTask = structuredClone(task);
        const originalOrder = structuredClone(order);
        task = {
          ...task,
          taskId: "replacement-task",
          orderId: "replacement-order",
        };
        order = { ...order, orderId: task.orderId };
        pauseNextTask = true;
        await trigger();
        assert.equal(pendingTaskResponses.length, 1);
        await pressComplete(r);
        assert.equal(
          typeof releaseComplete,
          "function",
          "real normal completion SDK request is pending",
        );
        const beforeOrders = orderReads;
        await act(async () => {
          pendingTaskResponses.shift()();
          await settle();
        });
        assert.equal(
          orderReads,
          beforeOrders,
          "background response arriving during completion must not continue with replacement order",
        );
        assert.equal(
          map().task.taskId,
          "owned-task-1",
          "default-first URL must retain current task while completing it",
        );
        const beforeStops = heartbeatStops;
        task = { ...originalTask, status: "completed" };
        order = originalOrder;
        await act(async () => {
          releaseComplete();
          await settle();
        });
        assert.ok(
          heartbeatStops > beforeStops,
          "original complete action still stops heartbeat",
        );
        assert.ok(
          alerts.some((row) => row[0] === "成功"),
          "original normal completion success callback is not swallowed",
        );
        assert.equal(
          store.has(pendingKey),
          false,
          "normal completion outbox is cleared",
        );
        assert.equal(
          map().task.status,
          "completed",
          "normal post-action full reload still completes",
        );
      } else if (
        scenario === "auto-order-forbidden" ||
        scenario === "auto-task-missing"
      ) {
        if (scenario === "auto-order-forbidden") orderReadStatus = 403;
        else missingTasks = true;
        await trigger();
        assert.equal(
          r.root.findAllByType(MapComponent).length,
          0,
          "authoritative missing/forbidden task must not retain an actionable old trip",
        );
        assert.equal(
          alerts.length,
          0,
          "background failure is shown without a modal",
        );
      } else if (scenario === "auto-action") {
        const timer = poll();
        await press(r, "接受任務");
        assert.equal(
          typeof releaseAccept,
          "function",
          "normal SDK accept request is pending",
        );
        const count = taskReads;
        await trigger(timer);
        assert.equal(
          taskReads,
          count,
          "an already queued poll cannot race the current Driver action",
        );
        await act(async () => {
          releaseAccept();
          await settle();
        });
        assert.equal(map().task.status, "accepted");
        poll();
      } else if (scenario === "auto-stale") {
        advanceRoute(2);
        pauseNextTask = true;
        await trigger();
        assert.equal(pendingTaskResponses.length, 1);
        const count = taskReads;
        await trigger();
        assert.equal(taskReads, count, "background loads do not overlap");
        advanceRoute(3);
        pauseNextTask = true;
        await press(r, "重新整理");
        assert.equal(pendingTaskResponses.length, 2);
        await act(async () => {
          pendingTaskResponses.shift()();
          await settle();
        });
        const currentCount = taskReads;
        await trigger();
        assert.equal(
          taskReads,
          currentCount,
          "obsolete response/finally cannot clear newer load's pending guard",
        );
        await act(async () => {
          pendingTaskResponses.shift()();
          await settle();
        });
        assertRoute(3);
      } else if (
        scenario === "auto-list-failure" ||
        scenario === "auto-order-failure" ||
        scenario === "auto-network-failure"
      ) {
        advanceRoute(2);
        if (scenario === "auto-list-failure") taskReadStatus = 503;
        else if (scenario === "auto-network-failure") taskReadStatus = -1;
        else orderReadStatus = 429;
        await trigger();
        assertRoute(1);
        assert.equal(
          alerts.length,
          0,
          "automatic read failure must not display a modal",
        );
        taskReadStatus = 200;
        orderReadStatus = 200;
        await trigger();
        assertRoute(2);
      } else if (
        scenario === "auto-unmount" ||
        scenario === "auto-cache-clear" ||
        scenario === "auto-identity-window"
      ) {
        advanceRoute(2);
        pauseNextTask = true;
        await trigger();
        assert.equal(pendingTaskResponses.length, 1);
        const previousOrderReads = orderReads;
        if (scenario === "auto-unmount") {
          await act(async () => {
            r.unmount();
            unmounted = true;
          });
          assert.equal(
            intervals.size,
            0,
            "unmount clears polling and duration timers",
          );
        } else if (scenario === "auto-identity-window") {
          let clearing;
          await act(async () => {
            clearing = api.clearDriverProvisioning();
            await settle();
          });
          assert.equal(typeof releaseSessionDelete, "function");
          await act(async () => {
            pendingTaskResponses.shift()();
            await settle();
          });
          assert.equal(
            orderReads,
            previousOrderReads,
            "already revoked session must invalidate request before async cache handlers run",
          );
          await act(async () => {
            releaseSessionDelete();
            await clearing;
            await settle();
          });
          assert.equal(
            [...intervals.values()].filter(
              (timer) => timer.milliseconds === 3_000,
            ).length,
            0,
            `identity loss stops polling; provisioned=${api.isDriverIdentityProvisioned()}; map=${r.root.findAllByType(MapComponent).length}; clears=${observedCacheClears}; timers=${JSON.stringify([...intervals.values()].map((t) => ({ ms: t.milliseconds, body: t.callback.toString() })))}`,
          );
        } else
          await act(async () => {
            await api.clearDriverProvisioning();
            await settle();
          });
        await act(async () => {
          if (pendingTaskResponses.length) pendingTaskResponses.shift()();
          await settle();
        });
        assert.equal(
          orderReads,
          previousOrderReads,
          "invalidated response cannot continue with stale order read",
        );
        if (!unmounted)
          assert.equal(
            r.root.findAllByType(MapComponent).length,
            0,
            "protected cache clear cannot be repopulated by old request",
          );
      } else {
        const priorOrder = order;
        const priorTask = structuredClone(task);
        advanceRoute(2);
        if (scenario === "auto-route-pair") {
          const nextOrder = order;
          const nextTask = task;
          order = priorOrder;
          await trigger();
          assertRoute(1);
          order = { ...nextOrder, routeRevision: undefined };
          await trigger();
          assertRoute(1);
          order = nextOrder;
          task = { ...nextTask, routeRevision: undefined };
          await trigger();
          assertRoute(1);
          task = nextTask;
        }
        await trigger();
        assertRoute(2);
        if (scenario === "auto-route-pair") {
          const nextOrder = order;
          const nextTask = task;
          order = priorOrder;
          task = priorTask;
          await trigger();
          assertRoute(2);
          order = nextOrder;
          task = nextTask;
        }
        const reader = require(
          path.join(app, "lib/driver-navigation.ts"),
        ).buildDriverTripNavigationModel;
        const strings = require(path.join(app, "lib/strings.ts")).driverStrings
          .trip.waypointVisits;
        let next = reader(map()).waypointProgress.next;
        assert.equal(next.sequence, 1);
        await press(r, strings.arrive + next.stop.label);
        next = reader(map()).waypointProgress.next;
        assert.equal(next.sequence, 1);
        assert.equal(next.action, "depart");
        await press(r, strings.depart + next.stop.label);
        next = reader(map()).waypointProgress.next;
        assert.equal(next.sequence, 2);
        assert.equal(
          next.stop.address,
          "updated dropoff 2",
          "normal mounted next-stop target uses latest future geometry",
        );
        assert.deepEqual(next.stop.coordinate, {
          latitude: order.dropoff.lat,
          longitude: order.dropoff.lng,
        });
        await press(r, strings.arrive + next.stop.label);
        assert.equal(
          reader(map()).waypointProgress.complete,
          true,
          "ordinary Driver visit handlers advance the same refreshed route to completion phase",
        );
        assert.equal(map().task.waypoints[0].routeRevision, 1);
        assert.equal(map().task.waypoints[0].address, "fixture pickup");
        assert.deepEqual(submittedVisits, [
          { action: "arrived", sequence: 1 },
          { action: "depart", sequence: 1 },
          { action: "arrived", sequence: 2 },
        ]);
      }
      process.stdout.write(
        JSON.stringify({
          scenario,
          actualTripAndSDK: true,
          taskReads,
          orderReads,
          automaticOwnedRouteRefresh: true,
        }) + "\n",
      );
      return;
    }
    assert.ok(
      text().includes("fixture pickup"),
      "initial successful read must show pickup",
    );
    assert.ok(
      text().includes("fixture dropoff"),
      "initial successful read must show dropoff",
    );
    orderReadStatus = scenario === "503" ? 503 : scenario === "403" ? 403 : 429;
    if (scenario === "different")
      task = { ...task, taskId: "owned-task-2", orderId: "same-order-2" };
    await press(r, "重新整理");
    await act(settle);
    assert.ok(
      orderReads >= 2,
      "exercise the original SDK refresh, not an injected state",
    );
    if (["different", "403"].includes(scenario)) {
      assert.ok(
        !text().includes("fixture pickup"),
        "never reuse a previous/different unavailable order",
      );
    } else {
      assert.ok(
        text().includes("fixture pickup"),
        "a temporary same-order refresh failure must not erase pickup",
      );
      assert.ok(
        text().includes("fixture dropoff"),
        "a temporary same-order refresh failure must not erase dropoff",
      );
      assert.ok(
        text().includes("行程資料暫時無法更新"),
        "the screen must disclose its retained snapshot",
      );
    }
    if (scenario === "recover") {
      orderReadStatus = 200;
      order = {
        ...order,
        pickup: { ...order.pickup, address: "updated pickup" },
      };
      await press(r, "重新整理");
      await act(settle);
      assert.ok(
        text().includes("updated pickup"),
        "a later successful refresh must replace the snapshot",
      );
      assert.ok(
        !text().includes("行程資料暫時無法更新"),
        "success clears the temporary-refresh notice",
      );
    }
    process.stdout.write(
      JSON.stringify({
        scenario,
        actualTripAndSDK: true,
        orderReads,
        retainedSameOrderOnly: true,
      }) + "\n",
    );
  } finally {
    unregisterClearObserver();
    await act(async () => {
      if (!unmounted) r.unmount();
    });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
