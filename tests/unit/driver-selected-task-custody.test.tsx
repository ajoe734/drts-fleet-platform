// @vitest-environment jsdom
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import * as sdk from "../../packages/api-client/src/index";
import * as contracts from "../../packages/contracts/src/index";
import type {
  DriverTaskRecord,
  OwnedOrderRecord,
  UnifiedDriverTaskView,
} from "@drts/contracts";

// Mount the complete current TSX screens with actual React hooks, app helpers,
// identity/client factory, completion queue and SDK. Native views/router/sensors
// and fetch are socket-free ports. This is not a device or browser E2E test.
const root = path.resolve(process.cwd());
type Props = Record<string, any>;
function nativeView(tag: string) {
  return ({
    children,
    onPress,
    onChangeText,
    accessibilityLabel,
    disabled,
    value,
    ...props
  }: Props) =>
    React.createElement(
      tag,
      {
        onClick: onPress,
        onChange: onChangeText
          ? (event: any) => onChangeText(event.target.value)
          : undefined,
        "aria-label": accessibilityLabel,
        disabled,
        value,
        "data-icon": props.name,
        "data-testid": props.testID,
      },
      children,
    );
}
const Box = nativeView("div");
const Text = nativeView("span");
const Pressable = nativeView("button");
const Input = nativeView("input");
const theme = new Proxy({}, { get: () => "#123456" });
const visual = ({
  children,
  title,
  subtitle,
  actions,
  bottomBar,
  footer,
  body,
  value,
  label,
  ...props
}: Props) =>
  React.createElement(
    "div",
    null,
    React.createElement("span", null, title),
    React.createElement("span", null, subtitle),
    React.createElement("span", null, label),
    React.createElement("span", null, value),
    React.createElement("span", null, body),
    children,
    actions,
    bottomBar,
    footer,
    props.onPress ? React.createElement(Pressable, props, children) : null,
  );
const Button = ({
  children,
  title,
  label,
  onPress,
  disabled,
  loading,
}: Props) =>
  React.createElement(
    Pressable,
    { onPress, disabled: disabled || loading },
    children ?? title ?? label,
  );

function task(
  taskId: string,
  status: DriverTaskRecord["status"],
  forwarded = false,
): DriverTaskRecord {
  return {
    taskId,
    orderId: `order-${taskId}`,
    dispatchJobId: `job-${taskId}`,
    assignmentId: `assignment-${taskId}`,
    driverId: "driver-001",
    vehicleId: "vehicle-001",
    sourcePlatform: forwarded ? "grab_taiwan" : null,
    routeProvided: true,
    waypoints: [],
    status,
    acceptedAt:
      status === "pending_acceptance" ? null : "2026-10-29T08:00:00.000Z",
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: status === "on_trip" ? "2026-10-29T08:01:00.000Z" : null,
    completedAt: status === "completed" ? "2026-10-29T08:02:00.000Z" : null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
    ...(forwarded ? { forwardedStatus: "completed_synced" } : {}),
  };
}
function order(record: DriverTaskRecord): OwnedOrderRecord {
  return {
    orderId: record.orderId,
    orderNo: record.orderId,
    status: record.status,
    orderDomain: record.sourcePlatform ? "forwarded" : "owned",
    serviceBucket: "standard_taxi",
    serviceProductCode: "taxi_realtime",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    pickup: { address: `pickup-${record.taskId}`, lat: 25, lng: 121 },
    dropoff: { address: `dropoff-${record.taskId}`, lat: 25.1, lng: 121.1 },
    passenger: { name: "模擬乘客", phone: "0900000000", count: 1 },
    fixedPrice: false,
    quotedFare: null,
    routeProvided: true,
    waypoints: [],
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    createdAt: "2026-10-29T08:00:00.000Z",
    updatedAt: "2026-10-29T08:02:00.000Z",
  } as unknown as OwnedOrderRecord;
}
function view(record: DriverTaskRecord): UnifiedDriverTaskView {
  return {
    taskId: record.taskId,
    orderId: record.orderId,
    orderDomain: record.sourcePlatform ? "forwarded" : "owned",
    sourcePlatform: record.sourcePlatform ? "grab_taiwan" : "drts",
    platformDisplayName: record.sourcePlatform ? "Grab Taiwan" : "DRTS",
    externalOrderId: null,
    nativeStatus: record.forwardedStatus ?? null,
    localStatus: record.status,
    driverActionState:
      record.status === "pending_acceptance"
        ? "action_required"
        : record.status === "completed"
          ? "completed"
          : "in_progress",
    ...(record.forwardedStatus === "broadcasted"
      ? {
          offerEpoch: 2,
          availableActions: [
            { action: "accept", enabled: true, riskLevel: "low" as const },
            { action: "reject", enabled: true, riskLevel: "medium" as const },
          ],
        }
      : {}),
    allowedActions:
      record.status === "pending_acceptance"
        ? ["accept", "reject"]
        : record.status === "completed"
          ? []
          : ["arrived_pickup", "start", "complete"],
    routeLocked: Boolean(record.sourcePlatform),
    fareAuthority: record.sourcePlatform ? "external_platform" : "drts",
    settlementAuthority: record.sourcePlatform ? "external_platform" : "drts",
    driverPayoutAuthority: record.sourcePlatform ? "external_platform" : "drts",
    requiresManualFallback: false,
    requiresReauth: false,
    syncIssueSummary: null,
    blockingReason: null,
    pickupSummary: `pickup-${record.taskId}`,
    dropoffSummary: `dropoff-${record.taskId}`,
    deadlineAt: null,
    updatedAt: "2026-10-29T08:02:00.000Z",
    orderSummary: {
      orderId: record.orderId,
      serviceBucket: "standard_taxi",
      serviceProductCode: "taxi_realtime",
      businessDispatchSubtype: null,
      dispatchSemantics: "realtime",
      fixedPrice: false,
      quotedFare: null,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createHarness(
  initial: DriverTaskRecord[],
  requestedTaskId?: string,
  onTripTiming: "immediate" | "delayed" = "immediate",
) {
  let records = structuredClone(initial);
  let reassignedOrderId: string | undefined;
  const readOrder = (record: DriverTaskRecord) => {
    const current = order(record);
    // A's task is cancelled while the order is still assigned to B.
    if (record.orderId === reassignedOrderId) current.status = "assigned";
    return current;
  };
  let routeParams: { taskId?: string } = requestedTaskId
    ? { taskId: requestedTaskId }
    : {};
  const requests: Array<{ method: string; pathname: string; body: any }> = [];
  const push = vi.fn();
  const alerts = vi.fn();
  let failList = false;
  let nextPostHold: Promise<void> | null = null;
  let nextListHold: { wait: Promise<void>; started: () => void } | null = null;
  const activeHeartbeat = {
    status: "active",
    message: null,
    latestUpdate: null,
  };
  const onTripRequested = deferred<void>();
  const onTripResponse = deferred<typeof activeHeartbeat>();
  const releaseOnTrip = () => onTripResponse.resolve(activeHeartbeat);
  const fetchPort = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, pathname, body });
      const response = (data: unknown, status = 200) =>
        new Response(
          JSON.stringify(
            status === 200
              ? { status: "success", data }
              : {
                  status: "error",
                  error: {
                    code: "SIM_READ_FAILURE",
                    message: "SIM read failed",
                  },
                },
          ),
          { status, headers: { "Content-Type": "application/json" } },
        );
      if (method === "POST" && nextPostHold) {
        const hold = nextPostHold;
        nextPostHold = null;
        await hold;
        if (pathname.startsWith("/api/driver/forwarded-orders/"))
          return response(null, 503);
      }
      if (pathname === "/api/driver/tasks") {
        // A delayed response can already contain the pre-reassignment list.
        const snapshot = response({ items: records });
        const hold = nextListHold;
        nextListHold = null;
        if (hold) {
          hold.started();
          await hold.wait;
        }
        return failList ? response(null, 503) : snapshot;
      }
      if (pathname === "/api/driver/task-views")
        return response({ items: records.map(view) });
      if (pathname.includes("platform-presence"))
        return response({ items: [], driverId: "driver-001", presences: [] });
      const detail = pathname.match(/^\/api\/driver\/tasks\/([^/]+)\/order$/);
      if (detail) {
        const selected = records.find(
          (row) => row.taskId === decodeURIComponent(detail[1]!),
        );
        return selected ? response(readOrder(selected)) : response(null, 404);
      }
      const orderDetail = pathname.match(/^\/api\/orders\/(.+)$/);
      if (orderDetail) {
        const selected = records.find(
          (row) => row.orderId === decodeURIComponent(orderDetail[1]!),
        );
        return selected ? response(readOrder(selected)) : response(null, 404);
      }
      const action = pathname.match(
        /^\/api\/driver\/tasks\/([^/]+)\/(accept|reject|depart|arrived_pickup|start|complete)$/,
      );
      if (method === "POST" && action) {
        const selected = records.find(
          (row) => row.taskId === decodeURIComponent(action[1]!),
        );
        if (!selected) return response(null, 404);
        const statuses = {
          accept: "accepted",
          reject: "rejected",
          depart: "enroute_pickup",
          arrived_pickup: "arrived_pickup",
          start: "on_trip",
          complete: "completed",
        } as const;
        selected.status = statuses[action[2] as keyof typeof statuses];
        if (selected.status === "accepted")
          selected.acceptedAt = body.acceptedAt;
        if (selected.status === "on_trip") selected.startedAt = body.startedAt;
        return response(selected);
      }
      throw new Error(`Unspecified fetch port: ${method} ${pathname}`);
    },
  );
  vi.stubGlobal("fetch", fetchPort);
  const cache = new Map<string, { exports: any }>();
  const ports: Record<string, any> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": sdk,
    "@drts/contracts": contracts,
    "react-native": {
      ActivityIndicator: Box,
      KeyboardAvoidingView: Box,
      Modal: Box,
      Image: Box,
      ScrollView: Box,
      Pressable,
      Text,
      View: Box,
      Alert: { alert: alerts },
      Platform: { OS: "web" },
      StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
      PanResponder: { create: () => ({ panHandlers: {} }) },
      Animated: {
        Value: class {
          setValue() {}
          stopAnimation() {}
          interpolate() {
            return 0;
          }
        },
        View: Box,
        spring: () => ({ start() {} }),
        timing: () => ({ start() {} }),
        sequence: () => ({ start() {} }),
      },
    },
    "expo-router": {
      useRouter: () => ({
        push,
        replace: vi.fn(),
        canDismiss: () => false,
        dismissAll: vi.fn(),
      }),
      useLocalSearchParams: () => routeParams,
      Redirect: Box,
    },
    "@expo/vector-icons": { Ionicons: Box },
    "expo-image-picker": {},
    "expo-constants": {
      __esModule: true,
      default: {
        expoConfig: {
          extra: {
            apiBaseUrl: "https://driver.example.invalid",
            driverActorId: "driver-001",
          },
        },
      },
    },
    "expo-secure-store": {
      getItemAsync: async () => null,
      setItemAsync: async () => undefined,
      deleteItemAsync: async () => undefined,
    },
    "@/components/canvas-primitives": {
      Banner: visual,
      Btn: Button,
      Card: visual,
      DL: visual,
      Field: visual,
      Input,
      KPI: visual,
      PageHeader: visual,
      Pill: visual,
      Shell: visual,
      driverCanvasTheme: theme,
    },
    "@/components/ui": { AuthorityBanner: visual, PlatformBadge: visual },
    "@/components/driver-trip-map": { __esModule: true, default: Box },
    "@/lib/driver-location-heartbeat": {
      getLatestDriverLocationUpdate: () => null,
      stopDriverLocationHeartbeat: async () => undefined,
      subscribeToDriverLocationUpdates: () => () => undefined,
      syncDriverLocationHeartbeat: (
        assignment: Pick<DriverTaskRecord, "taskId" | "status"> | null,
      ) => {
        if (
          assignment?.status === "on_trip" &&
          assignment.taskId === requestedTaskId
        ) {
          onTripRequested.resolve();
          if (onTripTiming === "immediate") releaseOnTrip();
          return onTripResponse.promise;
        }
        return Promise.resolve(activeHeartbeat);
      },
    },
    "@/lib/driver-tracking-recovery": {
      subscribeTrackingDiagnostic: () => () => undefined,
      formatTrackingGapNotice: () => null,
    },
  };
  function load(filename: string): any {
    const candidates = [
      filename,
      `${filename}.ts`,
      `${filename}.tsx`,
      path.join(filename, "index.ts"),
    ];
    const resolved = candidates.find((candidate) => existsSync(candidate));
    if (!resolved) throw new Error(`Unresolved current Source ${filename}`);
    const cached = cache.get(resolved);
    if (cached) return cached.exports;
    const module = { exports: {} as any };
    cache.set(resolved, module);
    const code = ts.transpileModule(readFileSync(resolved, "utf8"), {
      fileName: resolved,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const requirePort = (specifier: string) => {
      if (specifier === "./canvas-primitives")
        return ports["@/components/canvas-primitives"];
      if (specifier in ports) return ports[specifier];
      if (specifier.startsWith("@/"))
        return load(path.join(root, "apps/driver-app", specifier.slice(2)));
      if (specifier.startsWith("."))
        return load(path.resolve(path.dirname(resolved), specifier));
      throw new Error(`Unspecified module port: ${specifier}`);
    };
    new Function("require", "module", "exports", code)(
      requirePort,
      module,
      module.exports,
    );
    return module.exports;
  }
  return {
    Jobs: load(path.join(root, "apps/driver-app/app/jobs.tsx"))
      .default as React.ComponentType,
    Trip: load(path.join(root, "apps/driver-app/app/trip.tsx"))
      .default as React.ComponentType,
    requests,
    push,
    alerts,
    onTripHeartbeat: {
      requested: onTripRequested.promise,
      response: onTripResponse.promise,
      release: releaseOnTrip,
    },
    select: (taskId: string) => {
      routeParams = { taskId };
    },
    reorder: () => {
      records = [...records].reverse();
    },
    reassign: (taskId: string) => {
      const selected = records.find((record) => record.taskId === taskId);
      if (!selected) throw new Error("Unknown task");
      reassignedOrderId = selected.orderId;
      selected.status = "cancelled";
    },
    failList: () => {
      failList = true;
    },
    holdNextPost: () => {
      const hold = deferred<void>();
      nextPostHold = hold.promise;
      return { release: hold.resolve };
    },
    holdNextList: () => {
      const started = deferred<void>();
      const hold = deferred<void>();
      nextListHold = { wait: hold.promise, started: started.resolve };
      return { started: started.promise, release: hold.resolve };
    },
  };
}
// Trip no longer prints internal task/order IDs; it carries them as testIDs.
const shownTrip = (taskId: string) =>
  screen.queryByTestId(`driver-trip-task-${taskId}`);
const refresh = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "重新整理" });
const accept = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "接受任務" });
async function expectSelectedTask(taskId: string) {
  await waitFor(() => expect(shownTrip(taskId)).not.toBeNull());
  expect(screen.getByTestId(`driver-trip-order-order-${taskId}`)).toBeTruthy();
  expect(screen.queryByText(taskId)).toBeNull();
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe("Driver selected task custody through normal screens and SDK", () => {
  it.each(["card", "dense"])(
    "routes the %s row's taskId rather than the first task",
    async (layout) => {
      const h = createHarness([
        task("latest-active", "enroute_pickup"),
        task("selected-history", "completed"),
      ]);
      render(<h.Jobs />);
      // Rows carry the full task id only as a testID; cards show the route
      // and a short order code instead.
      const rowTestId = "driver-job-task-selected-history";
      await screen.findByTestId(rowTestId);
      expect(screen.queryByText("selected-history")).toBeNull();
      if (layout === "dense")
        fireEvent.click(screen.getByRole("button", { name: "清單檢視" }));
      const row = screen.getByTestId(rowTestId);
      expect(row.tagName).toBe("BUTTON");
      fireEvent.click(row);
      expect(h.push).toHaveBeenLastCalledWith({
        pathname: "/trip",
        params: { taskId: "selected-history" },
      });
    },
  );

  it.each(["immediate", "delayed"] as const)(
    "keeps selected task and order through arrival, boarding, completion and reordered refresh with %s on_trip location",
    async (timing) => {
      const h = createHarness(
        [
          task("other-terminal", "completed"),
          task("selected-active", "enroute_pickup"),
        ],
        "selected-active",
        timing,
      );
      render(<h.Trip />);
      await expectSelectedTask("selected-active");
      expect(shownTrip("other-terminal")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "抵達上車點" }));
      await waitFor(() =>
        expect(
          h.requests.some((request) =>
            request.pathname.endsWith("/selected-active/arrived_pickup"),
          ),
        ).toBe(true),
      );
      h.reorder();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "開始行程" })).toBeTruthy(),
      );
      fireEvent.click(screen.getByRole("button", { name: "開始行程" }));
      // The first on_trip render can still show the previous heartbeat as active.
      const completeButton = () =>
        screen.getByRole<HTMLButtonElement>("button", { name: "完成行程" });
      await waitFor(() => h.onTripHeartbeat.requested);
      if (timing === "delayed") {
        await waitFor(() => expect(completeButton().disabled).toBe(true));
      }
      await act(async () => {
        if (timing === "delayed") h.onTripHeartbeat.release();
        await h.onTripHeartbeat.response;
      });
      await waitFor(() => expect(completeButton().disabled).toBe(false));
      fireEvent.click(completeButton());
      fireEvent.click(await screen.findByRole("button", { name: "確認完成" }));
      await waitFor(() =>
        expect(
          h.requests
            .filter((request) => request.method === "POST")
            .map((request) => request.pathname),
        ).toEqual([
          "/api/driver/tasks/selected-active/arrived_pickup",
          "/api/driver/tasks/selected-active/start",
          "/api/driver/tasks/selected-active/complete",
        ]),
      );
      await expectSelectedTask("selected-active");
      expect(
        h.requests
          .filter((request) => request.pathname.endsWith("/order"))
          .every(
            (request) =>
              request.pathname === "/api/driver/tasks/selected-active/order",
          ),
      ).toBe(true);
    },
  );

  it.each(["first commit", "after effects"])(
    "observes reassignment on the original trip after a slow acceptance readback without a refresh click (%s)",
    async (timing) => {
      const h = createHarness(
        [task("original", "pending_acceptance"), task("other", "completed")],
        "original",
      );
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        let held!: ReturnType<typeof h.holdNextList>;
        const clickAccept = () => {
          expect(shownTrip("original")).not.toBeNull();
          expect(screen.queryByText("original")).toBeNull();
          expect(
            screen.getByTestId("driver-trip-order-order-original"),
          ).toBeTruthy();
          expect(accept().disabled).toBe(false);
          held = h.holdNextList();
          accept().click();
        };
        // The outer profiler runs after Trip's layout effects and before its
        // passive effects. A findBy/waitFor here could miss that first commit.
        await act(async () => {
          render(
            <React.Profiler
              id="trip"
              onRender={() => {
                if (timing === "first commit" && !held && shownTrip("original"))
                  clickAccept();
              }}
            >
              <h.Trip />
            </React.Profiler>,
          );
        });
        if (timing === "after effects") act(clickAccept);
        await act(async () => held.started);
        h.reassign("original");
        h.reorder();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(16_000);
        });
        expect(refresh().disabled).toBe(true);
        expect(accept().disabled).toBe(true);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
        });
        expect(refresh().disabled).toBe(true);
        expect(accept().disabled).toBe(true);
        fireEvent.click(accept());
        expect(
          h.requests.filter((r) => r.pathname === "/api/driver/tasks"),
        ).toHaveLength(2);
        await act(async () => held.release());
        await screen.findByRole("button", { name: "前往接送點" });
        expect(refresh().disabled).toBe(false);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
        await screen.findAllByText("任務已取消");
        await expectSelectedTask("original");
        expect(
          h.requests
            .filter((r) => r.pathname.endsWith("/order"))
            .map((r) => r.pathname),
        ).toEqual(Array(3).fill("/api/driver/tasks/original/order"));
        expect(shownTrip("other")).toBeNull();
        expect(screen.queryByRole("button", { name: "接受任務" })).toBeNull();
        expect(screen.queryByRole("button", { name: "前往接送點" })).toBeNull();
        expect(
          h.requests.filter((r) => r.method === "POST").map((r) => r.pathname),
        ).toEqual(["/api/driver/tasks/original/accept"]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["owned rejection", "/api/driver/tasks/first/reject"],
    ["forwarded acceptance", "/api/driver/forwarded-orders/first/accept"],
    ["forwarded rejection", "/api/driver/forwarded-orders/first/reject"],
    ["completion replay", "/api/driver/tasks/first/complete"],
  ] as const)(
    "keeps the new acceptance locked when the previous %s finishes",
    async (action, path) => {
      const replay = action === "completion replay";
      const forwarded = action.startsWith("forwarded");
      const first = task(
        "first",
        replay ? "on_trip" : "pending_acceptance",
        forwarded,
      );
      if (forwarded) first.forwardedStatus = "broadcasted";
      if (replay) {
        const completedAt = "2026-10-29T08:02:00.000Z";
        window.sessionStorage.setItem(
          "drts.driver.pendingTaskCompletion",
          JSON.stringify({
            taskId: first.taskId,
            driverId: first.driverId,
            requestId: "replay-first",
            command: { completedAt },
            createdAt: completedAt,
            updatedAt: completedAt,
          }),
        );
      }
      const h = createHarness(
        [first, task("second", "pending_acceptance")],
        "first",
      );
      // Let owned rejection reach readback; hold other writes at the HTTP boundary.
      const post = action === "owned rejection" ? null : h.holdNextPost();
      const mounted = render(<h.Trip />);
      await expectSelectedTask("first");
      const readback = post ? null : h.holdNextList();
      if (action === "forwarded acceptance") {
        fireEvent.click(screen.getByRole("button", { name: "接受平台訂單" }));
      } else if (!replay) {
        fireEvent.click(
          screen.getByRole("button", {
            name: forwarded ? "婉拒平台訂單" : "婉拒任務",
          }),
        );
        fireEvent.click(screen.getByRole("button", { name: "確認婉拒" }));
      }
      if (readback) await act(async () => readback.started);
      await waitFor(() =>
        expect(h.requests.find((r) => r.method === "POST")?.pathname).toBe(
          path,
        ),
      );
      if (forwarded)
        expect(
          h.requests.find((r) => r.method === "POST")?.body.expectedOfferEpoch,
        ).toBe(2);
      expect(refresh().disabled).toBe(true);

      h.select("second");
      mounted.rerender(<h.Trip />);
      await expectSelectedTask("second");
      expect(accept().disabled).toBe(false);
      const next = h.holdNextList();
      fireEvent.click(accept());
      await act(async () => next.started);
      const alerts = h.alerts.mock.calls.length;
      await act(async () => {
        post?.release();
        readback?.release();
      });
      expect(refresh().disabled).toBe(true);
      expect(accept().disabled).toBe(true);
      expect(h.alerts).toHaveBeenCalledTimes(alerts);
      await act(async () => next.release());
      await expectSelectedTask("second");
      expect(refresh().disabled).toBe(false);
      expect(
        h.requests.filter((r) => r.method === "POST").map((r) => r.pathname),
      ).toEqual([path, "/api/driver/tasks/second/accept"]);
    },
  );

  it.each([
    ["owned", "loaded"],
    ["owned", "still loading"],
    ["forwarded", "loaded"],
  ] as const)(
    "keeps an unanswered %s acceptance locked on return when the other task is %s",
    async (kind, otherTask) => {
      const forwarded = kind === "forwarded";
      const first = task("first", "pending_acceptance", forwarded);
      if (forwarded) first.forwardedStatus = "broadcasted";
      const h = createHarness(
        [first, task("second", "pending_acceptance")],
        "first",
      );
      const mounted = render(<h.Trip />);
      await expectSelectedTask("first");
      const acceptFirst = () =>
        forwarded
          ? screen.getByRole<HTMLButtonElement>("button", {
              name: "接受平台訂單",
            })
          : accept();
      const posts = () => h.requests.filter((r) => r.method === "POST");
      const post = h.holdNextPost();
      fireEvent.click(acceptFirst());
      await waitFor(() => expect(posts()).toHaveLength(1));
      expect(posts()[0]?.pathname).toBe(
        forwarded
          ? "/api/driver/forwarded-orders/first/accept"
          : "/api/driver/tasks/first/accept",
      );
      if (forwarded) expect(posts()[0]?.body.expectedOfferEpoch).toBe(2);

      const list = otherTask === "still loading" ? h.holdNextList() : null;
      h.select("second");
      mounted.rerender(<h.Trip />);
      if (list) {
        await act(async () => list.started);
      } else {
        await expectSelectedTask("second");
        expect(accept().disabled).toBe(false);
      }
      h.select("first");
      mounted.rerender(<h.Trip />);
      await expectSelectedTask("first");
      if (list) await act(async () => list.release());

      expect.soft(refresh().disabled).toBe(true);
      expect.soft(acceptFirst().disabled).toBe(true);
      if (forwarded) {
        const reject = screen.getByRole<HTMLButtonElement>("button", {
          name: "婉拒平台訂單",
        });
        expect.soft(reject.disabled).toBe(true);
        fireEvent.click(reject);
        const confirm = screen.queryByRole("button", { name: "確認婉拒" });
        if (confirm) fireEvent.click(confirm);
      } else {
        fireEvent.click(acceptFirst());
      }
      expect(posts()).toHaveLength(1);
      // The held owned POST succeeds. The forwarded POST returns HTTP 503.
      await act(async () => post.release());
      expect(refresh().disabled).toBe(false);
      expect(h.alerts).toHaveBeenCalledWith(
        forwarded ? "錯誤" : "成功",
        expect.any(String),
      );
      if (!forwarded)
        expect(screen.getByRole("button", { name: "前往接送點" })).toBeTruthy();
      expect(posts()).toHaveLength(1);
    },
  );

  it("isolates an old acceptance from a new departure after reopening the same task", async () => {
    const h = createHarness(
      [task("first", "pending_acceptance"), task("second", "completed")],
      "first",
    );
    const mounted = render(<h.Trip />);
    await expectSelectedTask("first");
    const previous = h.holdNextList();
    fireEvent.click(accept());
    await act(async () => previous.started);
    for (const taskId of ["second", "first"]) {
      h.select(taskId);
      mounted.rerender(<h.Trip />);
      await expectSelectedTask(taskId);
      expect(refresh().disabled).toBe(false);
    }
    const next = h.holdNextList();
    fireEvent.click(screen.getByRole("button", { name: "前往接送點" }));
    expect(
      h.requests.filter((r) => r.method === "POST").map((r) => r.pathname),
    ).toEqual([
      "/api/driver/tasks/first/accept",
      "/api/driver/tasks/first/depart",
    ]);
    await act(async () => next.started);
    await act(async () => previous.release());
    expect(refresh().disabled).toBe(true);
    await act(async () => next.release());
    await expectSelectedTask("first");
    expect(refresh().disabled).toBe(false);
    expect(screen.getByRole("button", { name: "抵達上車點" })).toBeTruthy();
  });

  it("reports a successful rejection before the trip tab switches to the next task", async () => {
    const h = createHarness([
      task("first", "pending_acceptance"),
      task("second", "pending_acceptance"),
    ]);
    render(<h.Trip />);
    await expectSelectedTask("first");
    fireEvent.click(screen.getByRole("button", { name: "婉拒任務" }));
    h.reorder();
    const list = h.holdNextList();
    fireEvent.click(screen.getByRole("button", { name: "確認婉拒" }));
    await act(async () => list.started);
    expect(h.requests.filter((r) => r.method === "POST")).toEqual([
      expect.objectContaining({
        pathname: "/api/driver/tasks/first/reject",
        body: { reasonCode: "driver_rejected" },
      }),
    ]);
    expect
      .soft(h.alerts)
      .toHaveBeenCalledWith("婉拒已送出", expect.any(String));
    await act(async () => list.release());
    await expectSelectedTask("second");
    expect(h.alerts).toHaveBeenCalledTimes(1);
    expect(accept().disabled).toBe(false);
  });

  it("preserves the existing first-task entry when no taskId is supplied", async () => {
    const h = createHarness([
      task("original-first", "completed"),
      task("other-history", "completed"),
    ]);
    render(<h.Trip />);
    await expectSelectedTask("original-first");
    expect(shownTrip("other-history")).toBeNull();
  });

  it("does not replace a missing selected task with a different actionable task", async () => {
    const h = createHarness(
      [task("other-active", "enroute_pickup")],
      "missing-task",
    );
    render(<h.Trip />);
    await screen.findByText("找不到所選任務，請返回任務清單重新整理。");
    expect(shownTrip("other-active")).toBeNull();
    expect(
      h.requests.some((request) => request.pathname.endsWith("/order")),
    ).toBe(false);
    expect(h.requests.some((request) => request.method === "POST")).toBe(false);
  });

  it("keeps a selected forwarded terminal task read-only instead of operating another owned task", async () => {
    const h = createHarness(
      [
        task("other-owned", "enroute_pickup"),
        task("forwarded-closed", "completed", true),
      ],
      "forwarded-closed",
    );
    render(<h.Trip />);
    await expectSelectedTask("forwarded-closed");
    expect(screen.queryByRole("button", { name: "抵達上車點" })).toBeNull();
    expect(screen.queryByRole("button", { name: "開始行程" })).toBeNull();
    expect(screen.queryByRole("button", { name: "完成行程" })).toBeNull();
    // Forwarded order details now arrive embedded in task-views'
    // orderSummary; no dedicated per-task order fetch is made for them.
    expect(
      h.requests.some((request) => request.pathname.endsWith("/order")),
    ).toBe(false);
    expect(h.requests.some((request) => request.method === "POST")).toBe(false);
  });

  it("loads a changed route selection and preserves canonical-list errors without fallback actions", async () => {
    const h = createHarness(
      [task("first-history", "completed"), task("second-history", "completed")],
      "first-history",
    );
    const mounted = render(<h.Trip />);
    await expectSelectedTask("first-history");
    const held = h.holdNextList();
    fireEvent.click(screen.getByRole("button", { name: "重新整理" }));
    await held.started;
    h.select("second-history");
    mounted.rerender(<h.Trip />);
    await expectSelectedTask("second-history");
    await act(async () => {
      held.release();
    });
    expect(shownTrip("first-history")).toBeNull();
    await expectSelectedTask("second-history");
    h.failList();
    fireEvent.click(screen.getByRole("button", { name: "重新整理" }));
    await waitFor(() => expect(shownTrip("second-history")).toBeNull());
    expect(h.requests.some((request) => request.method === "POST")).toBe(false);
  });
});
