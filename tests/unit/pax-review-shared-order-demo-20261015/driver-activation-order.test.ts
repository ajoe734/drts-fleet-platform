import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { runInThisContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { dispatchResponseDiagnostic } from "../../e2e/pax-review-shared-order/dispatch-diagnostic";
import { trackInterruptedRehearsal } from "../../e2e/pax-review-shared-order/interrupted-rehearsal-finalizer";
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
const { outputText } = ts.transpileModule(readSource(demoSpec), {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
  },
});

// ---------------------------------------------------------------------------
// The actual three-order journey against a fake clock
// ---------------------------------------------------------------------------

/** DISPATCH_ACCEPTANCE_TIMEOUT_MS default in owned-mobility.service.ts. */
const ACCEPTANCE_MS = 60_000;
/** Invitation, activation link and first jobs page: 45 seconds in total. */
const SLOW_ACTIVATION = { invite: 30_000, link: 10_000, jobs: 5_000 };
const NORMAL_ACTIVATION = { invite: 1000, link: 1000, jobs: 1000 };
/** One page or API read. The failed run took 10.7, 11.6 and 15.2 seconds. */
const READ_MS = 10_000;

// Milliseconds from report.json startTime to the job's [shared-order] lines.
// The checkpoints are fixed. Individual browser delays between checkpoints
// and the continuation (5s to load candidates, 3s to enable Ops) are fixtures.
const deployments = [
  {
    run: "53103444823",
    afterA: 544_139,
    afterB: 870_666,
    historical: 880_678,
    bookC: 883_983,
    startC: 902_930,
    inviteC: 949_556,
    // Invitation passed at 953772, link at 955033 and jobs at 955132.
    activation: { invite: 4216, link: 1261, jobs: 99 },
    disabledMs: 0,
    interrupted: "candidate loading",
  },
  {
    run: "53127901739",
    afterA: 561_237,
    afterB: 889_053,
    historical: 902_095,
    bookC: 903_566,
    startC: 912_857,
    inviteC: 957_447,
    activation: NORMAL_ACTIVATION,
    disabledMs: 3000,
    interrupted: "driver selection",
  },
] as const;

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
  text(): Promise<string>;
  finished(): Promise<null>;
  request(): {
    method(): string;
    allHeaders(): Promise<Record<string, string>>;
  };
};
type Options = {
  slow?: Label[];
  activationFails?: Label;
  timing?: (typeof deployments)[number];
  candidateDelayMs?: number;
  extraBeforeCMs?: number;
  bReadMs?: number;
  failure?:
    | "HTTP refusal"
    | "offline"
    | "disabled"
    | "cancel"
    | "ops"
    | "driver"
    | "record"
    | "capture"
    | "rating"
    | "history"
    | "close";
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
  let phaseDeadline = Infinity;
  const { timing, failure } = options;
  let waitingForAssignment = false;
  const attachments = new Map<string, string>();
  const closed = new Set<FakePage>();
  const orders: Order[] = [];
  const events: { at: number; order: Label; event: string }[] = [];
  const devices: FakePage[] = [];
  let currentToken = "";
  let supply = true;
  let controlsReadyAt = 0;
  let selectionStartedAt: number | undefined;
  let ids = 0;
  const uuid = () =>
    `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`;
  const current = () => orders.at(-1);
  const readMs = () =>
    current()?.label === "B" ? (options.bReadMs ?? READ_MS) : READ_MS;
  // A's device is activated before any order exists.
  const activatingFor = (): Label =>
    (["A", "B", "C"] as const)[devices.length - 1]!;
  const activationCost = () =>
    timing && activatingFor() === "C"
      ? timing.activation
      : options.slow?.includes(activatingFor())
        ? SLOW_ACTIVATION
        : NORMAL_ACTIVATION;
  const log = (event: string, order = current()!.label) =>
    events.push({ at: now, order, event });
  // The runner and nested test.step() count the same elapsed time. Never
  // derive a fixture's elapsed time from either limit or rewind the clock.
  function advance(ms: number, operation: string, timeout = Infinity) {
    if (ms < 0 || !Number.isFinite(ms))
      throw new Error(`Invalid time at ${operation}`);
    const deadline = Math.min(overallBudgetMs, phaseDeadline, now + timeout);
    if (now + ms >= deadline) {
      now = deadline;
      const limit =
        deadline === overallBudgetMs
          ? "total"
          : deadline === phaseDeadline
            ? "C step"
            : "action";
      throw new Error(`${limit} timeout at ${now} ms during ${operation}`);
    }
    now += ms;
  }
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
        now - order.assignedAt! >= ACCEPTANCE_MS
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
    text: async () => JSON.stringify({ data }),
    finished: async () => null,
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
    readonly traffic = new EventEmitter();
    on = this.traffic.on.bind(this.traffic);
    off = this.traffic.off.bind(this.traffic);
    constructor(readonly role: "pax" | "ops" | "driver") {}
    isClosed() {
      return closed.has(this);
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
      this.traffic.emit("response", response);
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
        if (pathname === "/api/passenger-app/rides") {
          log("history read");
          advance(READ_MS, "history read");
          const rows = failure === "history" ? orders.slice(0, 2) : orders;
          return reply("GET", url, {
            items: rows.map(({ id }) => ({ order_id: id })),
          });
        }
        if (pathname.endsWith("/driver/tasks"))
          return reply("GET", url, { items: [] });
        const id = pathname
          .split("/")
          .find((part) => /^[0-9a-f-]{36}$/.test(part));
        if (pathname.endsWith("/candidates")) {
          if (timing)
            advance(
              timing.inviteC - timing.startC,
              "queued reservation and empty candidates",
            );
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
        advance(READ_MS, "passenger authority");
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
      if (this.role === "pax" && url.endsWith("/rides"))
        advance(READ_MS, "history navigation");
      if (this.role !== "driver") return;
      if (url.includes("/driver-activate#token=")) {
        advance(activationCost().link, "driver activation");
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
      advance(readMs(), "driver jobs");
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
    async waitForFunction(_read: unknown, path: string) {
      expect(path).toBe(`/api/passenger-app/rides/${current()!.id}`);
      advance(READ_MS, "passenger cancellation read");
    }
    async reload() {
      if (this.role === "pax") {
        if (this.currentURL.endsWith("/rides")) {
          advance(9900, "history reload");
          return log("history refreshed");
        }
        advance(READ_MS, "cancelled ride reload");
        return log("passenger refreshed");
      }
      const order = byId(this.trip);
      advance(READ_MS, "cancelled task reload");
      this.emit(
        reply(
          "GET",
          `${env.PAX_REVIEW_DRIVER_ORIGIN}/api/review-driver-api/api/driver/tasks`,
          {
            items: [
              {
                task_id: order.taskId,
                order_id: order.id,
                driver_id: "pax-review-driver-a",
                status:
                  failure === "driver" ? "pending_acceptance" : order.status,
              },
            ],
          },
          { authorization: `Bearer ${this.token}` },
        ),
      );
    }
    getByLabel(label: string) {
      return new FakeLocator(this, label);
    }
    getByText(label: string | RegExp) {
      return new FakeLocator(
        this,
        label instanceof RegExp && label.test("已取消")
          ? "已取消"
          : String(label),
      );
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
    all() {
      return [this];
    }
    getByText(text: string) {
      expect(this.name).toBe(`a[href="/rides/${current()!.id}"]`);
      return new FakeLocator(this.page, text);
    }
    async isVisible() {
      return false;
    }
    async getAttribute() {
      return uuid();
    }
    async selectOption(value: string) {
      expect(value).toBe("pax-review-driver-a");
      await this.waitForEnabled();
    }
    async fill(value: string) {
      this.page.entered = value;
    }
    async innerText() {
      return this.text();
    }
    text() {
      const { shown, trip } = this.page;
      const order = current()!;
      const historyOrder = orders.find(
        ({ id }) => this.name === `a[href="/rides/${id}"]`,
      );
      if (historyOrder && this.page.url().endsWith("/rides")) {
        log("history link", historyOrder.label);
        return historyOrder.id;
      }
      const texts: Record<string, string | undefined> = {
        "ops-review-order-id": shown?.id,
        "ops-review-order-status":
          failure === "ops" && shown?.status === "cancelled"
            ? "assigned"
            : shown?.status,
        "ops-review-job-id": shown?.jobId,
        [`driver-trip-order-${trip}`]: trip || undefined,
        [`driver-trip-task-${order.taskId}`]:
          trip === order.id ? order.taskId : undefined,
        此行程已取消: order.status === "cancelled" ? "此行程已取消" : undefined,
        已取消: order.status === "cancelled" ? "已取消" : undefined,
        乘客取消: order.status === "cancelled" ? "乘客取消" : undefined,
      };
      const text = texts[this.name];
      if (text === undefined)
        throw new Error(`${this.name} is not on the page`);
      return text;
    }
    async waitForEnabled(timeout = 30_000) {
      if (this.name === "演練司機" || this.name === "發出司機裝置啟用連結") {
        if (current()?.label === "C") selectionStartedAt ??= now;
        advance(
          Math.max(0, controlsReadyAt - now),
          "driver selection",
          timeout,
        );
        return;
      }
      if (
        this.name !== "指派 pax-review-driver-a" ||
        current()?.label !== "C" ||
        this.page.candidates.length
      )
        return;
      advance(options.candidateDelayMs ?? 5000, "candidate loading", timeout);
      this.page.candidates = ["pax-review-driver-a"];
      log("candidate loaded");
    }
    async click() {
      await this.waitForEnabled();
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
      if (
        page.role === "driver" &&
        name === `driver-job-task-${current()?.taskId}`
      ) {
        const task = offered();
        if (!task) throw new Error("Missing pending task");
        advance(READ_MS, "open assigned task");
        page.trip = task.id;
        page.currentURL = page.currentURL.replace(/jobs$/, "trip");
        return;
      }
      switch (`${page.role}: ${name}`) {
        case "ops: 發出司機裝置啟用連結": {
          const order = activatingFor();
          log("activation started", order);
          if (options.activationFails === order) throw activationFailure;
          advance(activationCost().invite, "invitation");
          return post("/auth/driver/device/invite", {
            activation_token: "fixture",
          });
        }
        case "driver: 任務":
          advance(activationCost().jobs, "first jobs page");
          page.currentURL += "jobs";
          return log("activation finished", activatingFor());
        case "ops: 隱藏啟用連結":
          return;
        case "ops: 讀回同單":
          page.shown = byId(page.entered);
          if (page.shown.status === "cancelled") {
            advance(READ_MS, "Ops cancellation read");
            log("Ops refreshed");
          }
          return;
        case "ops: 建立同單派遣":
          return openJob("dispatch");
        case "ops: 依原流程重新派遣":
          log("redispatched");
          openJob("redispatch");
          if (timing || options.candidateDelayMs) page.candidates = [];
          return;
        case "ops: 暫停演練供給":
          supply = false;
          return log("supply paused");
        case "ops: 恢復演練供給":
          supply = failure !== "HTTP refusal" && failure !== "offline";
          controlsReadyAt =
            now + (failure === "disabled" ? 30_001 : (timing?.disabledMs ?? 0));
          for (const suffix of ["a", "b"]) {
            const id = `pax-review-driver-${suffix}`;
            page.emit(
              reply(
                "POST",
                `${env.PAX_REVIEW_OPS_ORIGIN}/control-plane-proxy/regulatory-registry/drivers/${id}/work-state`,
                {
                  driver_id: id,
                  work_state:
                    failure === "offline" && suffix === "a"
                      ? "offline"
                      : "available",
                },
                {},
                failure === "HTTP refusal" && suffix === "b" ? 503 : 201,
              ),
            );
          }
          return log("restore requested");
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
          advance(readMs(), "open current trip");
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
        case "pax: 取消行程": {
          const order = current()!;
          expect(order.status).toBe("assigned");
          log("cancel requested");
          const url = `${env.PAX_REVIEW_PASSENGER_ORIGIN}/api/passenger-app/rides/${order.id}/cancel`;
          page.traffic.emit("request", {
            url: () => url,
            method: () => "POST",
          });
          if (failure !== "cancel") order.status = "cancelled";
          return page.emit(
            reply("POST", url, {}, {}, failure === "cancel" ? 409 : 201),
          );
        }
        default:
          throw new Error(`Unexpected click on ${page.role}: ${name}`);
      }
    }
  }

  const activationFailure = new Error("controlled activation failure");
  /** Model Playwright locators and use Vitest for plain values. */
  const pageExpect = Object.assign(
    (actual: unknown, message?: string) => {
      if (actual instanceof FakeLocator)
        return {
          toBeVisible: async () => void actual.text(),
          toBeEnabled: (options?: { timeout?: number }) =>
            actual.waitForEnabled(options?.timeout),
          toBeDisabled: async () => {
            expect(actual.page.role).toBe("driver");
            expect(current()!.status).toBe("cancelled");
            log(`disabled ${actual.name}`);
          },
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

  // Fixture the earlier setup, bookings and A/B completion work at their
  // recorded boundaries. Execute the actual activations, B acceptance and
  // every step from C's dispatch through the final three-order history.
  let passenger: FakePage;
  const step = async (label: string, action: () => Promise<unknown>) => {
    if (timing) {
      if (label.startsWith("A Platform Admin")) {
        advance(timing.afterA - now, label);
        log("original trip readback");
      }
      if (label.startsWith("B Platform Admin")) {
        advance(timing.afterB - now, label);
        log("original trip readback");
      }
      if (label.startsWith("Platform Admin exact")) {
        advance(timing.historical - now, label);
        log("historical readback");
      }
      if (label === "C Passenger book") advance(timing.bookC - now, label);
    }
    if (label.endsWith("Passenger book")) {
      orders.push({
        label: label[0] as Label,
        id: uuid(),
        status: "ready_for_dispatch",
      });
      passenger.currentURL = `${env.PAX_REVIEW_PASSENGER_ORIGIN}/rides/${current()!.id}`;
      passenger.emit(
        reply(
          "POST",
          `${env.PAX_REVIEW_PASSENGER_ORIGIN}/api/passenger-app/rides`,
          { ride: { order: { order_id: current()!.id } } },
          {},
          201,
        ),
      );
      log("booked");
      if (label === "C Passenger book" && timing)
        advance(timing.startC - now + (options.extraBeforeCMs ?? 0), label);
      return current()!.id;
    }
    if (label === "Driver start") {
      current()!.status = "on_trip";
      return;
    }
    if (label.startsWith("Driver meter input and complete")) {
      current()!.status = "completed";
      return;
    }
    if (current()?.label === "C") {
      if (label.startsWith("C no supply")) log("cancellation phase started");
      const result = await action();
      if (label === "C Driver reads assigned task in jobs")
        log("pending task read");
      if (label === "C Driver reload reads the same cancelled task")
        log("cancelled task read");
      if (label.startsWith("All three independent orders"))
        log("history checked");
      return result;
    }
    if (
      label.endsWith("browser context") ||
      /^(?:Ops invite driver device|Driver opens the activation link|Driver open jobs after registration)$/.test(
        label,
      ) ||
      label === "B Ops create dispatch and assign" ||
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
      step: async (
        _label: string,
        action: () => Promise<unknown>,
        { timeout }: { timeout: number },
      ) => {
        phaseDeadline = now + timeout;
        try {
          return await action();
        } finally {
          phaseDeadline = Infinity;
        }
      },
    },
  );
  type Finalizer = typeof trackInterruptedRehearsal;
  const handedOver: NonNullable<Parameters<ReturnType<Finalizer>>[0]>[] = [];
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
      trackInterruptedRehearsal: (page, info, origin) => {
        const finish = trackInterruptedRehearsal(page, info, origin, {
          read: async (id) => ({
            order: { orderId: id, status: byId(id).status },
          }),
          cancel: async (id) => {
            log("cleanup cancel", byId(id).label);
            byId(id).status = "cancelled";
          },
        });
        return (started) => {
          if (started) handedOver.push(started);
          return finish(started);
        };
      },
    } satisfies { trackInterruptedRehearsal: Finalizer },
    "./pax-review-shared-order/evidence": {
      recordOrderEvidence: async (id: string, stage: string) => {
        expect(stage).toBe("C-cancelled-history");
        expect(id).toBe(current()!.id);
        advance(READ_MS, "cancelled order evidence");
        log("cancellation evidence");
        return [
          {
            order_id: failure === "record" ? orders[0]!.id : id,
            payment_status: failure === "capture" ? "captured" : undefined,
            rating_id: failure === "rating" ? uuid() : undefined,
          },
        ];
      },
    },
    "./pax-review-shared-order/passenger-ride-and-receipt": {
      assertPassengerAssignedRideDom: async () => {
        advance(readMs(), "passenger assigned ride");
      },
    },
  };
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
    newContext: async () => {
      const page = new FakePage(roles[opened++] ?? "driver");
      return {
        route: async () => {},
        close: async () => {
          if (failure === "close" && page.role === "ops")
            throw new Error("Ops context did not close");
          closed.add(page);
        },
        newPage: async () => {
          if (page.role === "pax") passenger = page;
          if (page.role === "driver") devices.push(page);
          return page;
        },
      };
    },
  };
  let error: unknown;
  try {
    await journey(
      { browser },
      {
        outputPath: (name: string) => name,
        attach: async (name: string, { body }: { body: string }) =>
          attachments.set(name, body),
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
    overallBudgetMs,
    selectionStartedAt,
    at,
    now,
    orders,
    closed,
    attachments,
    waitingForAssignment,
    activationFailure,
    events,
    devices,
    handedOver,
    /** Milliseconds from the assignment to the driver's answer or first read. */
    answered: (order: Label, event: string) =>
      (at(order, event) ?? Number.NaN) - (at(order, "assigned") ?? Number.NaN),
    activationMs: (order: Label) =>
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
      expect(run.error).toBeUndefined();
      for (const label of slow) expect(run.activationMs(label)).toBe(45_000);
      // B: passenger check, jobs and trip. C: passenger read and jobs.
      expect(run.answered("B", "accepted")).toBe(3 * READ_MS);
      expect(run.answered("C", "pending task read")).toBe(2 * READ_MS);
    },
  );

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
      "C cancellation phase started",
      "C supply paused",
      "C empty candidates read",
      "C restore requested",
      "C activation started",
      "C activation finished",
      "C redispatched",
      "C assigned",
      "C pending task read",
      "C cancel requested",
      "C passenger refreshed",
      "C Ops refreshed",
      "C cancelled task read",
      "C disabled 接受任務",
      "C disabled 開始行程",
      "C disabled 完成行程",
      "C cancellation evidence",
      "C history read",
      "C history refreshed",
      "B history link",
      "C history link",
      "C history checked",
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

describe("shared deployment three-order deadlines", () => {
  it.each(deployments)(
    "finishes $run after the old interruption during $interrupted",
    async (timing) => {
      const run = await runJourney({ timing });
      expect(run.at("A", "original trip readback")).toBe(timing.afterA);
      expect(run.at("B", "original trip readback")).toBe(timing.afterB);
      expect(run.at("B", "historical readback")).toBe(timing.historical);
      expect(run.at("C", "booked")).toBe(timing.bookC);
      expect(run.at("C", "cancellation phase started")).toBe(timing.startC);
      expect(run.selectionStartedAt).toBe(timing.inviteC);
      if (timing.run === "53103444823")
        expect(run.at("C", "activation finished")).toBe(955_132);
      expect(run.error).toBeUndefined();
      expect(run.overallBudgetMs - timing.startC).toBeGreaterThanOrEqual(
        150_000 + 30_000,
      );
      expect(run.at("C", "candidate loaded")).toBeLessThanOrEqual(
        run.at("C", "assigned")!,
      );
      expect(run.at("C", "cancelled task read")).toBeDefined();
      expect(run.at("C", "cancellation evidence")).toBeDefined();
      expect(run.at("C", "history checked")).toBe(run.now);
      expect(run.attachments.has("history-after-refresh")).toBe(true);
      expect(run.orders.map(({ status }) => status)).toEqual([
        "completed",
        "completed",
        "cancelled",
      ]);
      for (const event of ["booked", "history link"])
        expect(
          run.events.filter((e) => e.event === event).map((e) => e.order),
        ).toEqual(["A", "B", "C"]);
      expect(
        run.events.filter((e) => e.event === "cancel requested"),
      ).toHaveLength(1);
      expect(run.handedOver).toHaveLength(0);
      expect(run.closed.size).toBe(5);
    },
  );

  it("still enforces the total deadline during the final history refresh", async () => {
    const run = await runJourney({
      timing: deployments[1],
      extraBeforeCMs: 60_000,
    });
    expect(run.error).toEqual(
      new Error("total timeout at 1140000 ms during history reload"),
    );
    expect(run.at("C", "cancellation evidence")).toBeDefined();
    expect(run.attachments.has("history-after-refresh")).toBe(false);
    expect(run.handedOver).toHaveLength(1);
  });

  it("stops at the 150s cancellation step even with time left on the test", async () => {
    const timing = deployments[0];
    const run = await runJourney({ timing, candidateDelayMs: 10_000 });
    expect(run.error).toEqual(
      new Error("C step timeout at 1052930 ms during cancelled order evidence"),
    );
    expect(run.now - timing.startC).toBe(150_000);
    expect(run.now).toBeLessThan(run.overallBudgetMs);
    expect(run.at("C", "history read")).toBeUndefined();
  });

  it("times out on the missing candidate before starting an assignment waiter", async () => {
    const run = await runJourney({
      timing: deployments[0],
      candidateDelayMs: 30_001,
    });
    expect(run.error).toEqual(
      new Error("action timeout at 985132 ms during candidate loading"),
    );
    expect(run.waitingForAssignment).toBe(false);
    expect(run.at("C", "assigned")).toBeUndefined();
    expect(run.handedOver).toHaveLength(1);
  });

  it("withdraws a B offer when the three reads take sixty seconds", async () => {
    const run = await runJourney({ bReadMs: 20_000 });
    expect(run.answered("B", "timed out")).toBe(60_000);
    expect(run.error).toEqual(new Error("The offer has already timed out"));
    expect(run.at("B", "accepted")).toBeUndefined();
    expect(run.at("C", "booked")).toBeUndefined();
  });

  it.each([
    ["HTTP refusal", "Restore pax-review-driver-b supply"],
    ["offline", "Restore pax-review-driver-a did not confirm availability"],
    ["disabled", "action timeout at 987447 ms during driver selection"],
  ] as const)(
    "reports %s during supply restoration before sending an invitation",
    async (failure, message) => {
      const run = await runJourney({ timing: deployments[1], failure });
      expect(run.error).toMatchObject({
        message: expect.stringContaining(message),
      });
      expect(run.at("C", "activation started")).toBeUndefined();
      expect(run.at("C", "redispatched")).toBeUndefined();
      expect(run.handedOver).toHaveLength(1);
      expect(run.closed.size).toBe(4);
    },
  );

  it("keeps a refused cancellation unresolved without a second submission or history credit", async () => {
    const run = await runJourney({ timing: deployments[1], failure: "cancel" });
    expect(run.error).toMatchObject({
      message: expect.stringContaining("409"),
    });
    expect(
      run.events.filter((e) => e.event === "cancel requested"),
    ).toHaveLength(1);
    expect(run.at("C", "cleanup cancel")).toBeUndefined();
    expect(
      JSON.parse(run.attachments.get("interrupted-rehearsal-finalization")!),
    ).toMatchObject({
      originalJourneyStillFailed: true,
      unknownAcknowledgements: 0,
      results: run.orders.map(({ id, label }) => ({
        orderId: id,
        outcome: label === "C" ? "unresolved" : "already_terminal",
      })),
    });
    expect(run.at("C", "history read")).toBeUndefined();
    expect(run.closed.size).toBe(5);
  });

  it.each([
    ["ops", "assigned"],
    ["driver", "Driver task readback status mismatch"],
    ["record", "cancelled order"],
    ["capture", "cancelled order"],
    ["rating", "cancelled order"],
    ["history", "to contain"],
  ] as const)(
    "rejects invalid %s evidence even after the original cancellation succeeded",
    async (failure, message) => {
      const run = await runJourney({ timing: deployments[0], failure });
      expect(run.error).toMatchObject({
        message: expect.stringContaining(message),
      });
      expect(run.at("C", "cancel requested")).toBeDefined();
      expect(run.at("C", "history checked")).toBeUndefined();
      expect(run.handedOver).toHaveLength(1);
      expect(run.closed.size).toBe(5);
    },
  );

  it("cannot pass if an original context fails to close after history", async () => {
    const run = await runJourney({ timing: deployments[1], failure: "close" });
    expect(run.at("C", "history checked")).toBeDefined();
    expect(run.error).toEqual(new Error("Ops context did not close"));
    expect(run.closed.size).toBe(4);
  });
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
