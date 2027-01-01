import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { runInThisContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { dispatchResponseDiagnostic } from "../../e2e/pax-review-shared-order/dispatch-diagnostic";
import {
  observeSharedOrderDriverTasks,
  sharedOrderDriverSession,
} from "../../e2e/passenger-shared-order-observation";

// Deploy run 52920803233: the B order was assigned first and the driver's
// device activated afterwards, so the driver got to the acceptance 70.2 seconds
// later, when the order had timed out. To check an earlier version:
//   PAX_REVIEW_ACTIVATION_SOURCE_REF=<sha> pnpm exec vitest run <this file>
const sourceRef = process.env.PAX_REVIEW_ACTIVATION_SOURCE_REF;
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const readSource = (file: string) =>
  sourceRef ? git("show", `${sourceRef}:${file}`) : readFileSync(file, "utf8");

const demoSpec = "tests/e2e/pax-review-shared-order-demo.spec.ts";

// ---------------------------------------------------------------------------
// The actual three-order journey against a fake clock
// ---------------------------------------------------------------------------

/** DISPATCH_ACCEPTANCE_TIMEOUT_MS default in owned-mobility.service.ts. */
const ACCEPTANCE_SECONDS = 60;
/** Invitation, activation link and first jobs page: 45 seconds in total. */
const SLOW_ACTIVATION = { invite: 30, link: 10, jobs: 5 };
const NORMAL_ACTIVATION = { invite: 1, link: 1, jobs: 1 };
/** One page or API read. The failed run took 10.7, 11.6 and 15.2 seconds. */
const READ_SECONDS = 10;

type Label = "A" | "B" | "C";
type Order = {
  label: Label;
  id: string;
  status: string;
  jobId?: string;
  taskId?: string;
  assignedAt?: number;
};
type Reply = {
  url(): string;
  status(): number;
  json(): Promise<unknown>;
  request(): {
    method(): string;
    allHeaders(): Promise<Record<string, string>>;
  };
};
type Options = {
  slow?: Label[];
  activationFails?: Label;
  candidateDelayMs?: number;
};

const env = {
  PAX_REVIEW_SHARED_DEV_SMOKE: "true",
  PAX_REVIEW_PASSENGER_ORIGIN: "https://passenger.invalid",
  PAX_REVIEW_OPS_ORIGIN: "https://ops.invalid",
  PAX_REVIEW_DRIVER_ORIGIN: "https://ops.invalid",
  PAX_REVIEW_PLATFORM_ADMIN_ORIGIN: "https://admin.invalid",
  PAX_REVIEW_PASSENGER_ID_TOKEN: "fixture",
  PAX_REVIEW_OPS_ID_TOKEN: "fixture",
  PAX_REVIEW_DRIVER_ID_TOKEN: "fixture",
  PAX_REVIEW_PLATFORM_ADMIN_ID_TOKEN: "fixture",
};

async function runJourney(options: Options = {}) {
  let now = 0;
  let overallBudgetMs = 0;
  let activationEndMs = 0;
  let waitingForAssignment = false;
  const totalTimeout = new Error("Playwright total timeout");
  const orders: Order[] = [];
  const events: { at: number; order: Label; event: string }[] = [];
  const devices: FakePage[] = [];
  let currentToken = "";
  let supply = true;
  let ids = 0;
  const uuid = () =>
    `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`;
  const current = () => orders.at(-1);
  // A's device is activated before any order exists.
  const activatingFor = (): Label =>
    (["A", "B", "C"] as const)[devices.length - 1]!;
  const activationCost = () =>
    options.slow?.includes(activatingFor())
      ? SLOW_ACTIVATION
      : NORMAL_ACTIVATION;
  const log = (event: string, order = current()!.label) =>
    events.push({ at: now, order, event });
  const byId = (id: string) => {
    const order = orders.find((entry) => entry.id === id);
    if (!order) throw new Error(`Unknown order ${id}`);
    return order;
  };
  /** The dispatch scheduler: an offer nobody accepted in time is withdrawn. */
  const settle = () => {
    for (const order of orders)
      if (
        order.status === "assigned" &&
        now - order.assignedAt! > ACCEPTANCE_SECONDS
      ) {
        order.status = "dispatch_timeout";
        events.push({ at: now, order: order.label, event: "timed out" });
      }
  };
  const reply = (
    method: string,
    url: string,
    data: unknown,
    headers: Record<string, string> = {},
    status = 200,
  ): Reply => ({
    url: () => url,
    status: () => status,
    json: async () => ({ data }),
    request: () => ({ method: () => method, allHeaders: async () => headers }),
  });
  const offered = () => {
    settle();
    return orders.find((order) => order.status === "assigned");
  };

  /** Playwright's Page as far as the journey's own helpers use it. */
  class FakePage {
    currentURL = "about:blank";
    waiting: {
      matches: (response: Reply) => boolean;
      resolve: (response: Reply) => void;
    }[] = [];
    // Ops review page
    entered = "";
    shown: Order | undefined;
    candidates: string[] = [];
    // Driver page
    token = "";
    trip = "";
    constructor(readonly role: "pax" | "ops" | "driver") {}
    on() {}
    off() {}
    isClosed() {
      return false;
    }
    url() {
      return this.currentURL;
    }
    async screenshot() {
      return Buffer.from(this.role);
    }
    context() {
      return { setOffline: async () => {}, cookies: async () => [] };
    }
    waitForResponse(matches: (response: Reply) => boolean) {
      if (
        current()?.label === "C" &&
        matches(
          reply(
            "POST",
            env.PAX_REVIEW_OPS_ORIGIN + "/control-plane-proxy/dispatch/assign",
            {},
          ),
        )
      )
        waitingForAssignment = true;
      return new Promise<Reply>((resolve) =>
        this.waiting.push({ matches, resolve }),
      );
    }
    emit(response: Reply) {
      this.waiting = this.waiting.filter(({ matches, resolve }) => {
        if (!matches(response)) return true;
        resolve(response);
        return false;
      });
    }
    request = {
      get: async (url: string) => {
        settle();
        const { pathname } = new URL(url);
        const id = pathname
          .split("/")
          .find((part) => /^[0-9a-f-]{36}$/.test(part));
        if (pathname.endsWith("/candidates")) {
          log(supply ? "candidates read" : "empty candidates read");
          return reply("GET", url, {
            items: supply ? ["pax-review-driver-a", "pax-review-driver-b"] : [],
          });
        }
        const order = byId(id!);
        if (pathname.includes("/control-plane-proxy/orders/"))
          return reply("GET", url, {
            order_id: order.id,
            status: order.status,
            dispatch_semantics: "reservation",
            reservation_hold_status:
              order.status === "redispatch_required"
                ? "redispatch_queue"
                : "requested",
          });
        now += READ_SECONDS;
        return reply("GET", url, {
          ride: {
            order: { order_id: order.id, status: order.status },
            assignment: order.taskId
              ? { driver: { driver_id: "pax-review-driver-a" } }
              : null,
          },
        });
      },
    };
    async goto(url: string) {
      this.currentURL = url;
      if (this.role !== "driver") return;
      if (url.includes("/driver-activate#token=")) {
        now += activationCost().link;
        currentToken = this.token = `device-${devices.length}`;
        this.currentURL = url.replace(/driver-activate.*$/, "");
        this.emit(
          reply(
            "POST",
            `${env.PAX_REVIEW_OPS_ORIGIN}/auth/driver/device/register`,
            {
              driver_id: "pax-review-driver-a",
              access_token: this.token,
              token_type: "Bearer",
            },
          ),
        );
        return;
      }
      if (this.token !== currentToken)
        throw new Error("This device's session was replaced");
      now += READ_SECONDS;
      const task = offered();
      this.emit(
        reply(
          "GET",
          `${env.PAX_REVIEW_DRIVER_ORIGIN}/api/review-driver-api/api/driver/task-views`,
          {
            items: task
              ? [
                  {
                    task_id: task.taskId,
                    order_id: task.id,
                    local_status: "pending_acceptance",
                  },
                ]
              : [],
          },
          { authorization: `Bearer ${this.token}` },
        ),
      );
    }
    getByLabel(label: string) {
      return new FakeLocator(this, label);
    }
    getByText(label: string) {
      return new FakeLocator(this, label);
    }
    getByTestId(id: string) {
      return new FakeLocator(this, id);
    }
    getByRole(_role: string, { name }: { name: string }) {
      return new FakeLocator(this, name);
    }
    locator(selector: string) {
      return new FakeLocator(this, selector);
    }
  }

  class FakeLocator {
    constructor(
      readonly page: FakePage,
      readonly name: string,
    ) {}
    first() {
      return this;
    }
    async isVisible() {
      return false;
    }
    async getAttribute() {
      return uuid();
    }
    async selectOption(value: string) {
      expect(value).toBe("pax-review-driver-a");
    }
    async fill(value: string) {
      this.page.entered = value;
    }
    async innerText() {
      return this.text();
    }
    text() {
      const { shown, trip } = this.page;
      const texts: Record<string, string | undefined> = {
        "ops-review-order-id": shown?.id,
        "ops-review-order-status": shown?.status,
        "ops-review-job-id": shown?.jobId,
        [`driver-trip-order-${trip}`]: trip || undefined,
      };
      const text = texts[this.name];
      if (text === undefined)
        throw new Error(`${this.name} is not on the page`);
      return text;
    }
    async waitForCandidate() {
      if (
        this.name !== "指派 pax-review-driver-a" ||
        current()?.label !== "C" ||
        this.page.candidates.length
      )
        return;
      now += options.candidateDelayMs! / 1000;
      if (now * 1000 >= overallBudgetMs) {
        log("total timeout");
        throw totalTimeout;
      }
      this.page.candidates = ["pax-review-driver-a"];
      log("candidate loaded");
    }
    async click() {
      await this.waitForCandidate();
      const { page, name } = this;
      settle();
      const post = (path: string, data: unknown) =>
        page.emit(
          reply(
            "POST",
            `${env.PAX_REVIEW_OPS_ORIGIN}/control-plane-proxy${path}`,
            data,
            {},
            201,
          ),
        );
      const openJob = (path: string) => {
        const order = page.shown!;
        order.jobId = uuid();
        order.status = supply ? "ready_for_dispatch" : "redispatch_required";
        page.candidates = supply ? ["pax-review-driver-a"] : [];
        post(`/orders/${order.id}/${path}`, {});
      };
      switch (`${page.role}: ${name}`) {
        case "ops: 發出司機裝置啟用連結": {
          const order = activatingFor();
          log("activation started", order);
          if (options.activationFails === order) throw activationFailure;
          now += activationCost().invite;
          return post("/auth/driver/device/invite", {
            activation_token: "fixture",
          });
        }
        case "driver: 任務":
          now += activationCost().jobs;
          if (activatingFor() === "C" && options.candidateDelayMs) {
            activationEndMs = overallBudgetMs - 4868;
            now = activationEndMs / 1000;
          }
          page.currentURL += "jobs";
          return log("activation finished", activatingFor());
        case "ops: 隱藏啟用連結":
          return;
        case "ops: 讀回同單":
          page.shown = byId(page.entered);
          return;
        case "ops: 建立同單派遣":
          return openJob("dispatch");
        case "ops: 依原流程重新派遣":
          log("redispatched");
          openJob("redispatch");
          if (options.candidateDelayMs) page.candidates = [];
          return;
        case "ops: 暫停演練供給":
          supply = false;
          return log("supply paused");
        case "ops: 恢復演練供給":
          supply = true;
          return log("supply restored");
        case "ops: 指派 pax-review-driver-a": {
          const order = page.shown!;
          if (!page.candidates.includes("pax-review-driver-a"))
            throw new Error("No candidate to assign");
          Object.assign(order, {
            status: "assigned",
            assignedAt: now,
            taskId: uuid(),
          });
          log("assigned");
          return post("/dispatch/assign", {
            task_id: order.taskId,
            assignment_id: uuid(),
          });
        }
        case "driver: 開啟目前行程": {
          const task = offered();
          if (!task) throw new Error("The driver has no current trip");
          now += READ_SECONDS;
          page.trip = task.id;
          page.currentURL = page.currentURL.replace(/jobs$/, "trip");
          return;
        }
        case "driver: 接受任務": {
          const task = offered();
          if (!task) throw new Error("The offer has already timed out");
          task.status = "driver_accepted";
          log("accepted");
          return page.emit(
            reply(
              "POST",
              `${env.PAX_REVIEW_DRIVER_ORIGIN}/api/review-driver-api/api/driver/tasks/${task.taskId}/accept`,
              {},
            ),
          );
        }
        default:
          throw new Error(`Unexpected click on ${page.role}: ${name}`);
      }
    }
  }

  const activationFailure = new Error("controlled activation failure");
  const reachedPendingC = new Error("C's pending task was read");
  /** Playwright's own matchers for the fakes; Vitest's for plain values. */
  const pageExpect = Object.assign(
    (actual: unknown, message?: string) => {
      if (actual instanceof FakeLocator)
        return {
          toBeVisible: async () => void actual.text(),
          toBeEnabled: () => actual.waitForCandidate(),
          toHaveText: async (text: string) => expect(actual.text()).toBe(text),
        };
      if (actual instanceof FakePage) {
        const matches = (url: RegExp | ((url: URL) => boolean)) =>
          url instanceof RegExp
            ? url.test(actual.url())
            : url(new URL(actual.url()));
        return {
          toHaveURL: async (url: RegExp) => expect(matches(url)).toBe(true),
          not: {
            toHaveURL: async (url: RegExp) => expect(matches(url)).toBe(false),
          },
        };
      }
      return expect(actual, message);
    },
    {
      poll: (read: () => Promise<unknown>) => ({
        toBe: async (value: unknown) => expect(await read()).toBe(value),
      }),
    },
  );

  // Setup, payment, rating and history work on neither side of an activation.
  // Every other step below runs the journey's own code.
  const step = async (label: string, action: () => Promise<unknown>) => {
    if (label.endsWith("Passenger book")) {
      orders.push({
        label: label[0] as Label,
        id: uuid(),
        status: "ready_for_dispatch",
      });
      log("booked");
      return current()!.id;
    }
    if (label === "Driver start") {
      current()!.status = "on_trip";
      return;
    }
    if (label === "C Driver reads assigned task in jobs") {
      await action();
      log("pending task read");
      throw reachedPendingC;
    }
    const orderSteps = [
      "B Ops create dispatch and assign",
      "C no supply, redispatch and cancellation across roles",
      "C redispatch and load the same order's candidate",
      "C Ops assign the loaded candidate",
    ];
    if (
      label.endsWith("browser context") ||
      /^(?:Ops invite driver device|Driver opens the activation link|Driver open jobs after registration)$/.test(
        label,
      ) ||
      orderSteps.includes(label) ||
      (current()?.label === "B" &&
        /^Driver (?:read assigned trip|navigate to|open current|verify assigned|submit acceptance)/.test(
          label,
        ))
    )
      return action();
  };

  const cases = new Map<string, (...args: unknown[]) => Promise<void>>();
  type Setup = (
    fixtures: object,
    info: { title: string; setTimeout(ms: number): void },
  ) => void;
  let initialize: Setup | undefined;
  const register = Object.assign(
    (title: string, run: (...args: unknown[]) => Promise<void>) =>
      cases.set(title, run),
    {
      beforeEach: (hook: Setup) => {
        initialize = hook;
      },
      step: (_label: string, action: () => Promise<unknown>) => action(),
    },
  );
  const handedOver: { drivers: { page: unknown }[] }[] = [];
  const modules: Record<string, unknown> = {
    "@playwright/test": { expect: pageExpect, test: register },
    "node:fs/promises": {},
    "./passenger-shared-order-observation": {
      observeSharedOrderDriverTasks,
      sharedOrderDriverSession,
    },
    "./pax-review-shared-order/dispatch-diagnostic": {
      dispatchResponseDiagnostic,
    },
    "./pax-review-shared-order/progress": {
      createJourneyProgress: () => ({ step, response: () => {} }),
    },
    "./pax-review-shared-order/interrupted-rehearsal-finalizer": {
      trackInterruptedRehearsal:
        () => async (started: (typeof handedOver)[number]) =>
          void handedOver.push(started),
    },
    "./pax-review-shared-order/passenger-ride-and-receipt": {
      assertPassengerAssignedRideDom: async () => {
        now += READ_SECONDS;
      },
    },
  };
  const { outputText } = ts.transpileModule(readSource(demoSpec), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  });
  // Helpers that only skipped steps use are left out; reaching one fails with
  // "is not a function" instead of passing quietly.
  runInThisContext(`(function (require, exports, process) {${outputText}\n})`)(
    (name: string) => modules[name] ?? {},
    {},
    { env },
  );
  const entry = [...cases].find(([title]) =>
    title.startsWith("three new PG orders"),
  );
  if (!entry) throw new Error("Missing the actual three-order journey");
  const [title, journey] = entry;
  initialize?.(
    {},
    {
      title,
      setTimeout: (ms) => {
        overallBudgetMs = ms;
      },
    },
  );

  const roles = ["pax", "ops"] as const;
  let opened = 0;
  const browser = {
    newContext: async () => ({
      route: async () => {},
      close: async () => {},
      newPage: async () => {
        const page = new FakePage(roles[opened++] ?? "driver");
        if (page.role === "driver") devices.push(page);
        return page;
      },
    }),
  };
  let error: unknown;
  try {
    await journey(
      { browser },
      {
        outputPath: (name: string) => name,
        attach: async () => {},
        attachments: [],
      },
    );
  } catch (caught) {
    error = caught;
  }
  const at = (order: Label, event: string) =>
    events.find((entry) => entry.order === order && entry.event === event)?.at;
  return {
    error,
    reachedPendingC,
    overallBudgetMs,
    activationEndMs,
    waitingForAssignment,
    totalTimeout,
    activationFailure,
    events,
    devices,
    handedOver,
    /** Seconds from the assignment to the driver's answer or first read. */
    answered: (order: Label, event: string) =>
      (at(order, event) ?? Number.NaN) - (at(order, "assigned") ?? Number.NaN),
    activationSeconds: (order: Label) =>
      at(order, "activation finished")! - at(order, "activation started")!,
  };
}

describe("a 45-second device activation in the actual three-order journey", () => {
  it.each<{ slow: Label[] }>([
    { slow: ["B"] },
    { slow: ["C"] },
    { slow: ["B", "C"] },
  ])(
    "leaves the driver time to answer when it is slow for $slow",
    async ({ slow }) => {
      const run = await runJourney({ slow });
      expect(run.events.filter(({ event }) => event === "timed out")).toEqual(
        [],
      );
      expect(run.error).toBe(run.reachedPendingC);
      for (const label of slow) expect(run.activationSeconds(label)).toBe(45);
      // B: passenger check, jobs and trip. C: passenger read and jobs.
      expect(run.answered("B", "accepted")).toBe(3 * READ_SECONDS);
      expect(run.answered("C", "pending task read")).toBe(2 * READ_SECONDS);
    },
  );

  it("53103444823 runs out of total time during C candidate loading without starting an assignment waiter", async () => {
    const run = await runJourney({ candidateDelayMs: 5000 });
    expect(run.overallBudgetMs).toBe(960000);
    expect(run.activationEndMs).toBe(955132);
    expect(run.error).toBe(run.totalTimeout);
    expect(
      run.events
        .filter((e) => e.order === "C")
        .slice(-2)
        .map((e) => e.event),
    ).toEqual(["redispatched", "total timeout"]);
    expect(run.handedOver).toHaveLength(1);
    expect(run.waitingForAssignment).toBe(false);
  });

  it("activates each device after the previous order and before its own assignment", async () => {
    const run = await runJourney();
    expect(
      run.events
        .filter(({ order }) => order !== "A")
        .map(({ order, event }) => `${order} ${event}`),
    ).toEqual([
      "B booked",
      "B activation started",
      "B activation finished",
      "B assigned",
      "B accepted",
      "C booked",
      "C supply paused",
      "C empty candidates read",
      "C supply restored",
      "C activation started",
      "C activation finished",
      "C redispatched",
      "C assigned",
      "C pending task read",
    ]);
  });

  it.each([
    ["B", 1],
    ["C", 2],
  ] as const)(
    "hands over %s's own new page when its activation fails",
    async (order, device) => {
      const run = await runJourney({ activationFails: order });
      expect(run.error).toBe(run.activationFailure);
      expect(run.handedOver).toHaveLength(1);
      expect(run.handedOver[0]!.drivers[0]!.page).toBe(run.devices[device]);
      expect(run.devices).toHaveLength(device + 1);
    },
  );
});

// ---------------------------------------------------------------------------
// The same order in every browser journey
// ---------------------------------------------------------------------------

type Step = {
  kind: "activate" | "assign" | "answer";
  /** Undefined when the source does not name one; it then means any driver. */
  driver: string | undefined;
  where: string;
};
type Sources = { list: () => string[]; read: (file: string) => string };
type FunctionNode = ts.FunctionLikeDeclaration & { body: ts.Node };

const repository: Sources = {
  list: () =>
    sourceRef
      ? git("ls-tree", "-r", "--name-only", sourceRef, "tests/e2e")
          .split("\n")
          .filter(Boolean)
      : readdirSync("tests/e2e", { recursive: true, encoding: "utf8" }).map(
          (file) => posix.join("tests/e2e", file),
        ),
  read: readSource,
};

/** Closing an interrupted trip needs a new device for an order that already
 * has its driver, so it is the one place that activates after an assignment. */
const RECOVERY = /\/interrupted-rehearsal-finalizer\.ts$/;

/** Walks each `test()` callback in source order, following the helpers it
 * calls inside tests/e2e. Endpoints mark the steps, so a new helper needs no
 * registration here. `catch` blocks are recovery and are not followed. */
function journeys({ list, read }: Sources) {
  const files = new Set(list());
  const parsed = new Map<string, ReturnType<typeof parse>>();
  const followed = new Map<string, Step[]>();

  function parse(file: string) {
    const ast = ts.createSourceFile(
      file,
      read(file),
      ts.ScriptTarget.Latest,
      true,
    );
    const functions = new Map<string, FunctionNode>();
    const methods = new Map<string, FunctionNode>();
    const imports = new Map<string, { file: string; name: string }>();
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body)
        functions.set(node.name.text, node as FunctionNode);
      else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) ||
          ts.isFunctionExpression(node.initializer))
      )
        functions.set(node.name.text, node.initializer as FunctionNode);
      else if (
        ts.isMethodDeclaration(node) &&
        ts.isClassDeclaration(node.parent) &&
        node.body
      )
        methods.set(node.name.getText(ast), node as FunctionNode);
      else if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.startsWith(".")
      ) {
        const target = `${posix.join(posix.dirname(file), node.moduleSpecifier.text).replace(/\.ts$/, "")}.ts`;
        const bindings = node.importClause?.namedBindings;
        if (files.has(target) && bindings && ts.isNamedImports(bindings))
          for (const { name, propertyName } of bindings.elements)
            imports.set(name.text, {
              file: target,
              name: (propertyName ?? name).text,
            });
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    return { ast, functions, methods, imports };
  }
  const load = (file: string) => {
    if (!parsed.has(file)) parsed.set(file, parse(file));
    return parsed.get(file)!;
  };
  type Target = { file: string; node: FunctionNode };
  const find = (file: string, name: string): Target | undefined => {
    const { functions, imports } = load(file);
    const node = functions.get(name);
    if (node) return { file, node };
    const imported = imports.get(name);
    return imported && find(imported.file, imported.name);
  };
  // Most calls are Playwright's own; merge the class methods once per file.
  const reachable = new Map<string, Map<string, Target>>();
  const findMethod = (file: string, name: string) => {
    let known = reachable.get(file);
    if (!known) {
      known = new Map();
      const { imports } = load(file);
      const sources = [...imports.values()].map((entry) => entry.file);
      for (const source of new Set([...sources, file]))
        for (const [method, node] of load(source).methods)
          known.set(method, { file: source, node });
      reachable.set(file, known);
    }
    return known.get(name);
  };

  const literal = (node: ts.Expression | undefined, driver?: string) => {
    if (!node) return undefined;
    if (ts.isIdentifier(node) && node.text === "driverId") return driver;
    if (!ts.isStringLiteralLike(node)) return undefined;
    return /^[ab]$/.test(node.text)
      ? `pax-review-driver-${node.text}`
      : node.text;
  };

  function walk(root: ts.Node, file: string, driver?: string): Step[] {
    const { ast } = load(file);
    const steps: Step[] = [];
    const mark = (node: ts.Node, kind: Step["kind"]) =>
      steps.push({
        kind,
        driver,
        where: `${file}:${ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1}`,
      });
    const visit = (node: ts.Node): void => {
      if (
        ts.isCatchClause(node) ||
        ts.isTypeNode(node) ||
        ts.isFunctionDeclaration(node) ||
        (ts.isVariableDeclaration(node) &&
          node.initializer &&
          (ts.isArrowFunction(node.initializer) ||
            ts.isFunctionExpression(node.initializer)))
      )
        return;
      const text = ts.isRegularExpressionLiteral(node)
        ? node.text.replace(/\\/g, "").replace(/\$?\/[a-z]*$/, "")
        : ts.isStringLiteralLike(node) ||
            ts.isTemplateHead(node) ||
            ts.isTemplateMiddleOrTemplateTail(node)
          ? node.text
          : "";
      if (/auth\/driver\/device\/invite$/.test(text)) mark(node, "activate");
      // The second form is the ordinary workspace's control, whose helper
      // builds both its selector and its path from `assign` or `reassign`.
      else if (/dispatch\/(?:re)?assign$|ops-dispatch-$/.test(text))
        mark(node, "assign");
      else if (/\/(?:accept|cancel)$|^accept$/.test(text)) mark(node, "answer");
      ts.forEachChild(node, visit);
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      const target = ts.isIdentifier(callee)
        ? find(file, callee.text)
        : ts.isPropertyAccessExpression(callee)
          ? findMethod(file, callee.name.text)
          : undefined;
      if (target && !RECOVERY.test(target.file))
        steps.push(...follow(target, node.arguments, driver));
    };
    ts.forEachChild(root, visit);
    return steps;
  }

  function follow(
    { file, node }: Target,
    args: ts.NodeArray<ts.Expression>,
    caller?: string,
  ) {
    const index = node.parameters.findIndex(
      (parameter) =>
        ["driverId", "driver"].includes(
          parameter.name.getText(load(file).ast),
        ) && (parameter.type?.getText(load(file).ast) ?? "string") !== "Page",
    );
    const driver =
      index < 0
        ? undefined
        : args[index]
          ? literal(args[index], caller)
          : literal(node.parameters[index]!.initializer);
    const key = `${file}:${node.pos}:${driver}`;
    const known = followed.get(key);
    if (known) return known;
    followed.set(key, []); // A recursive call adds nothing new.
    const steps = walk(node, file, driver);
    followed.set(key, steps);
    return steps;
  }

  const found: { file: string; title: string; steps: Step[] }[] = [];
  for (const file of [...files].filter((name) => name.endsWith(".spec.ts"))) {
    const { ast } = load(file);
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "test" &&
        node.arguments.length > 1
      )
        found.push({
          file,
          title: node.arguments[0]!.getText(ast),
          steps: walk(node.arguments.at(-1)!, file),
        });
      else ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  return found;
}

/** An activation while the same driver still has an unanswered offer. */
function lateActivations(steps: Step[]) {
  const late: string[] = [];
  let offers: Step[] = [];
  for (const step of steps)
    if (step.kind === "assign") offers.push(step);
    else if (step.kind === "answer") offers = [];
    else
      for (const offer of offers)
        if (!offer.driver || !step.driver || offer.driver === step.driver)
          late.push(`${step.where} activates after ${offer.where} assigned`);
  return [...new Set(late)];
}

describe("activation and assignment order in every browser journey", () => {
  const fixture = (body: string) =>
    lateActivations(
      journeys({
        list: () => ["tests/e2e/fixture.spec.ts", "tests/e2e/helpers.ts"],
        read: (file) =>
          file.endsWith("helpers.ts")
            ? `export async function registerDriver(ops: Page, driver: Page, base, step, driverId = "pax-review-driver-a") {
                 await step("invite", () => ops.waitForResponse((r) => r.url().endsWith("/auth/driver/device/invite")));
               }
               export async function assign(ops, driverId = "pax-review-driver-a", reassign = false) {
                 ops.waitForResponse((r) => r.url().endsWith(reassign ? "/dispatch/reassign" : "/dispatch/assign"));
               }
               export async function accept(driver) {
                 await driver.waitForResponse((r) => /\\/driver\\/tasks\\/[^/]+\\/accept$/.test(r.url()));
               }`
            : `import { accept, assign, registerDriver as activate } from "./helpers";
               test("journey", async () => { ${body} });`,
      })[0]!.steps,
    );
  const activate = "await activate(ops, driver, base, step);";
  const activateB = `await activate(ops, driver, base, step, "pax-review-driver-b");`;
  const assign = `await step("assign", async () => { return assign(ops); });`;

  it("reports an activation between an assignment and the driver's answer", () => {
    expect(fixture(assign + activate)).toEqual([
      "tests/e2e/helpers.ts:2 activates after tests/e2e/helpers.ts:5 assigned",
    ]);
    expect(fixture(activate + assign + activate)).toHaveLength(1);
    expect(fixture(activateB + assign + activate)).toHaveLength(1);
  });

  it("allows an earlier activation, another driver, an answered offer and recovery", () => {
    for (const body of [
      activate + assign,
      activate + assign + activateB,
      activate + assign + "await accept(driver);" + activate + assign,
      `try { ${activate + assign} } catch { ${activate} }`,
    ])
      expect(fixture(body), body).toEqual([]);
  });

  it("finds no late activation in the current journeys", () => {
    const found = journeys(repository);
    const late = found.flatMap(({ file, title, steps }) =>
      lateActivations(steps).map((reason) => `${file} ${title}: ${reason}`),
    );
    expect(late).toEqual([]);
    // Each of these journeys must really have been followed to both steps.
    for (const file of [
      demoSpec,
      "tests/e2e/pax-review-additional-branches.spec.ts",
      "tests/e2e/pax-real-dispatch-timeout.spec.ts",
      "tests/e2e/ops-review-recovery.spec.ts",
      "tests/e2e/pax-bureau-acceptance/matching-timeout.spec.ts",
      "tests/e2e/pax-bureau-acceptance/on-trip-cancellation.spec.ts",
      "tests/e2e/pax-review-shared-order-airport.spec.ts",
      "tests/e2e/pax-review-shared-order-travel.spec.ts",
      "tests/e2e/shared-dev-noncore-journey/noncore-journey.spec.ts",
    ]) {
      const kinds = found
        .filter((journey) => journey.file === file)
        .flatMap(({ steps }) => steps.map(({ kind }) => kind));
      expect(kinds, file).toContain("activate");
      expect(kinds.lastIndexOf("assign"), file).toBeGreaterThan(
        kinds.indexOf("activate"),
      );
    }
  }, 30_000);
});
