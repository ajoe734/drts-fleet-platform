import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { Page, TestInfo } from "@playwright/test";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The finalizer, its passenger read, completeStartedTrip and the hosted callers
// below are the real sources. Only browser pages, HTTP answers, the passenger
// login and the device registration are fixtures, so nothing here is browser or
// shared-environment acceptance.
const ports = vi.hoisted(() => ({
  login: vi.fn(),
  registerDriver: vi.fn(),
  expect: undefined as unknown,
}));
vi.mock("@playwright/test", async () => {
  const { expect: check } = await import("vitest");
  ports.expect = Object.assign(
    (value: unknown, message?: string) =>
      value && typeof value === "object" && "uiPort" in value
        ? {
            toBeVisible: async () =>
              check((value as { visible?: unknown }).visible).toBe(true),
            toBeEnabled: async () => undefined,
          }
        : check(value, message),
    {
      poll: (read: () => Promise<unknown>) => ({
        toBe: async (wanted: unknown) => check(await read()).toBe(wanted),
        toBeGreaterThan: async (floor: number) =>
          check(await read()).toBeGreaterThan(floor),
      }),
    },
  );
  return { expect: ports.expect };
});
vi.mock(
  "../../e2e/pax-review-shared-order/additional-journey",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    registerDriver: ports.registerDriver,
  }),
);
vi.mock(
  "../../e2e/pax-bureau-acceptance/otp-consent-journey",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    loginPassenger: ports.login,
  }),
);

const journey =
  await import("../../e2e/pax-review-shared-order/additional-journey");
const finalizer =
  await import("../../e2e/pax-review-shared-order/interrupted-rehearsal-finalizer");

const DRIVER_A = "pax-review-driver-a";
const DRIVER_B = "pax-review-driver-b";
const orderId = "d982636e-90fe-4af3-9a9c-b5b266f55662";
const otherOrderId = "1534dbdf-1048-430d-b84a-0f1e7fb3619c";
const taskId = "5b0f8b7e-0c55-4f0b-8a53-6d1b0c0f7a11";
const base = "https://driver.invalid/review-driver";
const step = (async (_name: string, operation: () => Promise<unknown>) =>
  operation()) as Parameters<typeof journey.completeStartedTrip>[4];

const complete = [
  "goto /review-driver/jobs",
  `open ${taskId}`,
  "實際起步費=85",
  "實際里程費=0",
  "實際延滯費=0",
  "實際夜間加成=20",
  "實際車資總額=105",
  "完成行程",
  "確認完成",
];

type Task = {
  task_id: string;
  order_id: string;
  assignment_id: string;
  driver_id: string;
  status: string;
};
type World = {
  /** Persisted status, as both Passenger and Ops read it. */
  status: string;
  opsStatus: string;
  passengerReadStatus: number;
  passengerOrderId: string;
  rideDriverId: string;
  tasks: Task[];
  opsReadStatus: number;
  duration: string;
  completionPersists: boolean;
  driverClosed: boolean;
  opsClosed: boolean;
};

const task = (values: Partial<Task> = {}): Task => ({
  task_id: taskId,
  order_id: orderId,
  assignment_id: "assignment-1",
  driver_id: DRIVER_A,
  status: "on_trip",
  ...values,
});

function setup(values: Partial<World> = {}) {
  const world: World = {
    status: "on_trip",
    opsStatus: values.status ?? "on_trip",
    passengerReadStatus: 200,
    passengerOrderId: orderId,
    rideDriverId: DRIVER_A,
    tasks: [task()],
    opsReadStatus: 200,
    duration: "00:00:25",
    completionPersists: true,
    driverClosed: false,
    opsClosed: false,
    ...values,
  };
  // Everything the Driver page was asked to do. Every request port below only
  // has `get`, so a completion or cancellation API call would throw.
  const actions: string[] = [];
  const offline = vi.fn();
  const answer = (status: number, data: unknown) => ({
    status: () => status,
    ok: () => status < 400,
    json: async () => ({ data }),
  });

  const pax = Object.assign(new EventEmitter(), {
    context: () => ({ setOffline: vi.fn() }),
    waitForTimeout: vi.fn(),
    request: {
      get: vi.fn(async () =>
        answer(world.passengerReadStatus, {
          ride: {
            order: { order_id: world.passengerOrderId, status: world.status },
            assignment: {
              assignment_id: "assignment-1",
              driver: { driver_id: world.rideDriverId },
              vehicle: { vehicle_id: "pax-review-vehicle-a" },
            },
            booking_quote: {
              estimated_min: 105,
              tariff_snapshot: { base_fare: 85 },
            },
          },
        }),
      ),
    },
  });

  const ops = {
    isClosed: () => world.opsClosed,
    goto: vi.fn(),
    request: {
      get: vi.fn(async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === "/control-plane-proxy/driver/tasks") {
          const wanted = searchParams.get("orderId");
          return answer(world.opsReadStatus, {
            items: world.tasks.filter(
              (item) => !wanted || item.order_id === wanted,
            ),
          });
        }
        expect(pathname).toBe(`/control-plane-proxy/orders/${orderId}`);
        return answer(world.opsReadStatus, {
          order_id: orderId,
          status: world.opsStatus,
        });
      }),
    },
  };

  let shown = "";
  let completed: ((response: unknown) => void) | undefined;
  const text = (label: string | RegExp) => ({
    uiPort: true,
    visible: shown === "trip",
    first: () => text(label),
    locator: () => ({
      getByText: (pattern: RegExp) => ({
        innerText: async () => {
          if (!pattern.test(world.duration))
            throw new Error("Timeout waiting for the Driver clock");
          return world.duration;
        },
      }),
      getByRole: () => ({
        fill: async (value: string) => void actions.push(`${label}=${value}`),
      }),
    }),
  });
  const driver = {
    isClosed: () => world.driverClosed,
    context: () => ({ setOffline: offline }),
    goto: async (url: string) => {
      actions.push(`goto ${new URL(url).pathname}`);
      shown = "jobs";
    },
    getByTestId: (id: string) => ({
      click: async () => {
        expect(shown).toBe("jobs");
        actions.push(`open ${id.replace("driver-job-task-", "")}`);
        shown = "trip";
      },
      waitFor: async () => {
        expect(id).toBe(`driver-trip-order-${orderId}`);
        expect(shown).toBe("trip");
      },
    }),
    getByText: text,
    getByRole: (_role: string, { name }: { name: string }) => ({
      uiPort: true,
      visible: shown === "trip",
      click: async () => {
        actions.push(name);
        if (name !== "確認完成") return;
        if (world.completionPersists) world.status = "completed";
        completed?.({
          status: () => 200,
          url: () =>
            `https://driver.invalid/api/driver/tasks/${taskId}/complete`,
          request: () => ({ method: () => "POST" }),
        });
      },
    }),
    waitForResponse: (matches: (response: unknown) => boolean) =>
      new Promise((resolve, reject) => {
        completed = (response) =>
          matches(response)
            ? resolve(response)
            : reject(new Error("Unexpected Driver command"));
      }),
  };

  const info = {
    outputDir: "/unused-local-browser-output",
    timeout: 960_000,
    setTimeout: vi.fn(),
    attach: vi.fn(),
  };
  const attachment = (name: string) => {
    const call = info.attach.mock.calls.find(([title]) => title === name);
    if (!call) throw new Error(`Missing attachment ${name}`);
    return { json: JSON.parse(call[1].body), raw: call[1].body as string };
  };
  return {
    world,
    actions,
    offline,
    pax: pax as unknown as Page & EventEmitter,
    ops: ops as unknown as Page,
    opsPort: ops,
    driver: driver as unknown as Page,
    info: info as unknown as TestInfo,
    infoPort: info,
    attachment,
  };
}

/** The journey's own create-ride response, the only way an order is "its own". */
function acknowledge(pax: EventEmitter, id = orderId) {
  pax.emit("response", {
    request: () => ({ method: () => "POST" }),
    status: () => 201,
    url: () => `${journey.PAX}/api/passenger-app/rides`,
    json: async () => ({ data: { ride: { order: { order_id: id } } } }),
  });
}

beforeEach(() => {
  ports.login.mockReset();
  ports.registerDriver.mockReset();
});

describe("a journey that fails after its own trip started", () => {
  async function failAfterStart(
    values: Partial<World> = {},
    handOver: "pages" | "no-pages" | "other-driver" = "pages",
    own = true,
  ) {
    const s = setup(values);
    const finish = finalizer.trackInterruptedRehearsal(
      s.pax,
      s.info,
      journey.PAX,
    );
    if (own) acknowledge(s.pax);
    await finish(
      handOver === "no-pages"
        ? undefined
        : {
            ops: s.ops,
            drivers: [
              {
                driverId: handOver === "other-driver" ? DRIVER_B : DRIVER_A,
                page: s.driver,
                base,
              },
            ],
            step,
          },
    );
    const { json, raw } = s.attachment("interrupted-rehearsal-finalization");
    return { ...s, report: json, raw };
  }

  it("completes it on the original Driver screen and reads it back", async () => {
    const { actions, report, infoPort } = await failAfterStart();
    expect(actions).toEqual(complete);
    expect(report).toMatchObject({
      originalJourneyStillFailed: true,
      onlyNewOrdersCreatedByThisJourney: [orderId],
      startedTripsNotCreatedByThisJourney: [],
      results: [
        {
          orderId,
          taskId,
          outcome: "completed_through_original_driver_flow",
          before: { status: "on_trip", driverId: DRIVER_A },
          after: { orderId, status: "completed", driverId: DRIVER_A },
        },
      ],
    });
    expect(infoPort.setTimeout).toHaveBeenCalledExactlyOnceWith(1_140_000);
  });

  it.each<[string, Partial<World>, ("pages" | "no-pages" | "other-driver")?]>([
    ["the Driver page is closed", { driverClosed: true }],
    ["the Ops page is closed", { opsClosed: true }],
    ["no page was handed over", {}, "no-pages"],
    ["only another driver's page is open", {}, "other-driver"],
    ["Ops cannot be read", { opsReadStatus: 503 }],
    ["Ops has no started task", { tasks: [task({ status: "cancelled" })] }],
    [
      "the task is another driver's",
      { tasks: [task({ driver_id: DRIVER_B })] },
    ],
    [
      "the task is from another assignment",
      { tasks: [task({ assignment_id: "assignment-2" })] },
    ],
    [
      "two started tasks claim the order",
      { tasks: [task(), task({ task_id: "second" })] },
    ],
    [
      "the passenger reads a different order",
      { passengerOrderId: otherOrderId },
    ],
  ])(
    "touches nothing and stays unresolved when %s",
    async (_, values, pages) => {
      const { actions, offline, report } = await failAfterStart(values, pages);
      expect(actions).toEqual([]);
      expect(offline).not.toHaveBeenCalled();
      expect(report.results).toEqual([
        expect.objectContaining({
          orderId,
          outcome: "unresolved",
          error: expect.any(String),
        }),
      ]);
    },
  );

  it("leaves proof_pending for its original completion flow", async () => {
    const { actions, report } = await failAfterStart({
      status: "proof_pending",
      tasks: [task({ status: "proof_pending" })],
    });
    expect(actions).toEqual([]);
    expect(report.results).toMatchObject([
      { orderId, outcome: "original_completion_required" },
    ]);
  });

  it("reports a started trip it did not create without touching it", async () => {
    const { actions, report } = await failAfterStart(
      {
        tasks: [task(), task({ order_id: otherOrderId, driver_id: DRIVER_B })],
      },
      "pages",
      false,
    );
    expect(actions).toEqual([]);
    expect(report.results).toEqual([]);
    expect(report.startedTripsNotCreatedByThisJourney).toEqual([
      { orderId, driverId: DRIVER_A, outcome: "unresolved" },
    ]);
  });

  it("does not claim a completion that is not persisted, or copy the page error", async () => {
    const { actions, report, raw } = await failAfterStart({
      completionPersists: false,
    });
    expect(actions.at(-1)).toBe("確認完成");
    expect(report.results).toMatchObject([
      {
        outcome: "unresolved",
        error: "Original Driver completion did not finish",
      },
    ]);
    expect(raw).not.toContain("expected 'on_trip'");
  });
});

describe("the named interrupted trip", () => {
  async function closeOut(
    values: Partial<World> = {},
    target = finalizer.INTERRUPTED_TRIP_20261222,
  ) {
    const s = setup(values);
    const newPage = vi.fn(async (role: "pax" | "driver") =>
      role === "pax" ? s.pax : s.driver,
    );
    let error: unknown;
    await finalizer
      .finishNamedInterruptedTrip(
        target,
        { ops: s.ops, newPage, driverBase: base, step },
        s.info,
      )
      .catch((reason: unknown) => {
        error = reason;
      });
    return {
      ...s,
      newPage,
      error,
      report: s.attachment("named-interrupted-trip-completion").json,
    };
  }

  it("logs in only the named phone, reads the order back, then completes it", async () => {
    const s = await closeOut({ duration: "100:00:05" });
    expect(s.error).toBeUndefined();
    expect(ports.login).toHaveBeenCalledExactlyOnceWith(
      s.pax,
      "0900000066",
      false,
    );
    expect(ports.registerDriver).toHaveBeenCalledExactlyOnceWith(
      s.ops,
      s.driver,
      base,
      step,
      DRIVER_A,
    );
    expect(s.actions).toEqual(complete);
    expect(s.report).toMatchObject({
      orderId,
      driverId: DRIVER_A,
      taskId,
      outcome: "completed_through_original_driver_flow",
      before: { status: "on_trip" },
      after: { status: "completed" },
      countsAsEvidenceForThisRelease: false,
    });
  });

  it.each(["completed", "cancelled"])(
    "needs no login once Ops reads it as %s",
    async (status) => {
      const s = await closeOut({ status });
      expect(s.error).toBeUndefined();
      expect(s.report.outcome).toBe("already_terminal");
      expect(s.newPage).not.toHaveBeenCalled();
      expect(ports.login).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Partial<World>]>([
    ["the passenger cannot read the order", { passengerReadStatus: 404 }],
    ["the passenger reads another order", { passengerOrderId: otherOrderId }],
    [
      "the assigned driver differs",
      {
        rideDriverId: DRIVER_B,
        tasks: [task({ driver_id: DRIVER_B })],
      },
    ],
    [
      "Ops assigns the task elsewhere",
      { tasks: [task({ driver_id: DRIVER_B })] },
    ],
    ["the trip has not started", { status: "arrived_pickup" }],
    ["the trip is waiting for proof", { status: "proof_pending" }],
    ["Ops cannot read the order", { opsReadStatus: 404 }],
  ])("stops before any Driver registration when %s", async (_, values) => {
    const s = await closeOut(values);
    expect(s.error).toBeInstanceOf(Error);
    expect(s.report.outcome).toBe("unresolved");
    expect(ports.registerDriver).not.toHaveBeenCalled();
    expect(s.newPage).not.toHaveBeenCalledWith("driver");
    expect(s.actions).toEqual([]);
  });

  it.each([
    { orderId: "" },
    { orderId: "f55662" },
    { driverId: "" },
    { driverId: "drv-demo-001" },
    { phone: "0912345678" },
  ])("refuses a target that is not explicitly named: %o", async (change) => {
    const s = await closeOut(
      {},
      { ...finalizer.INTERRUPTED_TRIP_20261222, ...change },
    );
    expect(s.error).toBeInstanceOf(Error);
    expect(s.opsPort.request.get).not.toHaveBeenCalled();
    expect(s.newPage).not.toHaveBeenCalled();
  });
});

const parse = (path: string) =>
  ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
const compile = (source: string) =>
  ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
function find<T extends ts.Node>(
  root: ts.Node,
  accept: (node: ts.Node) => node is T,
): T {
  let found: T | undefined;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (accept(node)) found = node;
    else ts.forEachChild(node, visit);
  };
  visit(root);
  if (!found) throw new Error("Missing original source");
  return found;
}
/** The callback of the original `name("title…", callback)` call. */
function callbackOf(root: ts.SourceFile, name: string, title: string) {
  const call = find(
    root,
    (node): node is ts.CallExpression =>
      ts.isCallExpression(node) &&
      node.expression.getText(root) === name &&
      !!node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text.startsWith(title),
  );
  return `(${call.arguments[1]!.getText(root)})`;
}
function declarationOf(root: ts.SourceFile, name: string) {
  return find(
    root,
    (node): node is ts.FunctionDeclaration | ts.VariableStatement =>
      (ts.isFunctionDeclaration(node) && node.name?.text === name) ||
      (ts.isVariableStatement(node) &&
        node.declarationList.declarations[0]?.name.getText(root) === name),
  ).getText(root);
}

describe("the hosted callers", () => {
  const primary = new Error("controlled journey failure");
  function globals() {
    const handedOver = vi.fn();
    const page = (role: string) => ({
      role,
      on: () => undefined,
      goto: async () => {
        throw primary;
      },
    });
    const contexts: string[] = [];
    return {
      handedOver,
      page,
      scope: {
        PAX: "https://passenger.invalid",
        OPS: "https://ops.invalid",
        DRIVER: base,
        sharedDev: true,
        publicPassenger: true,
        privateDriverOrigin: "https://driver.invalid",
        process: { env: new Proxy({}, { get: () => "fixture" }) },
        createJourneyProgress: () => ({ step, response: () => undefined }),
        trackInterruptedRehearsal: () => async (pages: unknown) =>
          handedOver(pages),
        roleBrowser: async (_browser: unknown, role: string) => page(role),
      },
      browser: {
        newContext: async () => {
          const role = ["pax", "ops", "driver"][contexts.length] ?? "extra";
          contexts.push(role);
          return { newPage: async () => page(role), close: async () => {} };
        },
      },
      info: { outputPath: (name: string) => name, attach: async () => {} },
    };
  }

  it.each([
    ["pax-review-shared-order-demo.spec.ts", "a wheelchair booking", DRIVER_B],
    [
      "pax-review-additional-branches.spec.ts",
      "additional real orders",
      DRIVER_A,
    ],
  ])(
    "%s hands over its open pages and still fails",
    async (file, title, driverId) => {
      const g = globals();
      const run = runInNewContext(
        compile(callbackOf(parse(`tests/e2e/${file}`), "test", title)),
        g.scope,
      );
      await expect(run({ browser: g.browser }, g.info)).rejects.toBe(primary);
      expect(g.handedOver).toHaveBeenCalledExactlyOnceWith({
        ops: expect.objectContaining({ role: "ops" }),
        drivers: [
          { driverId, page: expect.objectContaining({ role: "driver" }), base },
        ],
        step,
      });
    },
  );

  it("the on-trip cancellation journey hands over both drivers and still fails", async () => {
    const g = globals();
    const source = parse(
      "tests/e2e/pax-bureau-acceptance/on-trip-cancellation-journey.ts",
    );
    const run = runInNewContext(
      `${compile(declarationOf(source, "onTripCancellationRejectionJourney"))}; onTripCancellationRejectionJourney;`,
      { ...g.scope, exports: {} },
    );
    const [previous, current] = [g.page("a"), g.page("b")];
    await expect(
      run(g.page("pax"), g.page("ops"), previous, current, base, step, g.info),
    ).rejects.toBe(primary);
    expect(g.handedOver).toHaveBeenCalledExactlyOnceWith({
      ops: expect.objectContaining({ role: "ops" }),
      drivers: [
        { driverId: DRIVER_A, page: previous, base },
        { driverId: DRIVER_B, page: current, base },
      ],
      step,
    });
  });
});

describe("the live Driver clock", () => {
  const readers = {
    "additional journeys": async (duration: string) => {
      const s = setup({ duration });
      await s.driver.goto(`${base}/jobs`);
      await s.driver.getByTestId(`driver-job-task-${taskId}`).click();
      await journey.completeStartedTrip(s.driver, s.pax, orderId, s.ops, step);
    },
    "three-role journey": async (duration: string) => {
      const s = setup({ duration });
      const wait = runInNewContext(
        compile(
          callbackOf(
            parse("tests/e2e/pax-review-shared-order-demo.spec.ts"),
            "step",
            "Driver waits for live trip duration",
          ),
        ),
        {
          ...journey,
          driver: s.driver,
          expect: ports.expect,
        },
      );
      await wait();
    },
  };
  describe.each(Object.entries(readers))("%s", (_, read) => {
    it.each(["00:00:21", "99:59:59", "100:00:00", "1000:00:00"])(
      "accepts %s",
      async (duration) => {
        await expect(read(duration)).resolves.toBeUndefined();
      },
    );
    it.each(["9:59:59", "100:60:00", "100:00:60", "100:0:00", "100:00", "--"])(
      "rejects %s",
      async (duration) => {
        await expect(read(duration)).rejects.toThrow("Driver clock");
      },
    );
  });
});

describe("a refused passenger quote", () => {
  const source = parse("tests/e2e/pax-real-quote-expiry.spec.ts");
  const trace = "0d2f6c1e-7a44-4b0e-9c7b-2f7f0a1b2c3d";
  const secrets =
    /25\.0129|121\.4627|0900000066|private-token|Google routes|html/;

  async function quote(status: number, body: unknown) {
    const click = vi.fn();
    const response = {
      status: () => status,
      url: () => "https://passenger.invalid/api/passenger-app/quotes",
      request: () => ({ method: () => "POST", postDataJSON: () => ({}) }),
      json: async () => {
        if (typeof body === "string") throw new SyntaxError(body);
        return body;
      },
    };
    const run = runInNewContext(
      compile(
        [
          "PUBLIC_PREPARE_TRACE",
          // Absent before the diagnostic existed; the same call then fails with
          // only "expected 502 to be 201".
          ...[
            "PUBLIC_QUOTE_CODES",
            "PUBLIC_PROVIDER_STATUSES",
            "passengerQuoteDiagnostic",
          ].filter((name) => source.text.includes(name)),
          "TTL_MS",
          "quote",
        ]
          .map((name) => declarationOf(source, name))
          .join("\n"),
      ) + "\nquote;",
      {
        URL,
        camel: journey.camel,
        expect: ports.expect,
        pax: {
          waitForResponse: async (matches: (value: unknown) => boolean) => {
            expect(matches(response)).toBe(true);
            return response;
          },
          getByRole: () => ({ click }),
          getByLabel: () => ({ uiPort: true, visible: true }),
        },
      },
    );
    let failure = "";
    const result = await run().catch((error: Error) => {
      failure = error.message;
    });
    expect(click, "The quote is requested once").toHaveBeenCalledOnce();
    expect(failure).not.toMatch(secrets);
    return { result, failure };
  }
  const envelope = (code: string, details: unknown = {}) => ({
    error: {
      code,
      message: "Google routes refused 25.0129,121.4627 private-token",
      details,
      trace_id: trace,
    },
  });

  it.each<[string, number, unknown, string]>([
    [
      "a refused provider key",
      502,
      envelope("GEO_PROVIDER_REJECTED", { http_status: 403, provider: "x" }),
      `status=502 code=GEO_PROVIDER_REJECTED reason=provider-http-403 trace=${trace}`,
    ],
    [
      "an unusable provider route",
      502,
      envelope("GEO_ROUTE_INVALID_RESPONSE"),
      `status=502 code=GEO_ROUTE_INVALID_RESPONSE reason=unclassified trace=${trace}`,
    ],
    [
      "a code outside the list",
      502,
      envelope("private-token", { http_status: "private-token" }),
      `status=502 code=unclassified reason=unclassified trace=${trace}`,
    ],
    [
      "a BFF refusal",
      403,
      { error: "CSRF_CHECK_FAILED" },
      "status=403 code=CSRF_CHECK_FAILED reason=unclassified trace=unavailable",
    ],
    [
      "a platform page",
      502,
      "<html>0900000066</html>",
      "status=502 code=unclassified reason=non-json trace=unavailable",
    ],
    [
      "an unexpected success status",
      200,
      { data: { phone: "0900000066" } },
      "status=200 code=unclassified reason=non-api-envelope trace=unavailable",
    ],
  ])(
    "still fails, naming only safe fields for %s",
    async (_, status, body, text) => {
      const { failure } = await quote(status, body);
      expect(failure).toContain(`Passenger quote ${text}`);
      expect(failure).toContain(`expected ${status} to be 201`);
    },
  );

  it("changes nothing for a 201 quote", async () => {
    const snapshot = "7c1f1a52-3a0d-4a57-9a0e-0f8a3a4f1b22";
    const { result, failure } = await quote(201, {
      data: {
        service_area_result: "serviceable",
        fare_snapshot_id: snapshot,
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      },
    });
    expect(failure).toBe("");
    expect(result).toMatchObject({ snapshotId: snapshot });
  });
});
