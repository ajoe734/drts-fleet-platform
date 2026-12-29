/**
 * The parts of the driver App's Android emulator check that need no emulator.
 *
 * REAL: the local service answering over HTTP, the judge and the receipt, the
 * App's own queue of positions with a real SQLite file, the way it sends on a
 * phone (driver-fetch.native.ts and ApiClient), and run-emulator.sh's own
 * functions. SIMULATED: the phone around that (its clock, its network, the
 * native half of expo/fetch and the driver), and `adb`. The hosted workflow
 * covers the App itself.
 *
 * One complete run is played through the service once. Every way it can go wrong
 * is that same log with one thing changed.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createDriverBearerClient,
  type ApiClientConfig,
} from "@drts/api-client";
import type { SubmitDriverSosEventCommand } from "@drts/contracts";

type Position = {
  eventId: string;
  deviceId: string;
  sequenceNo: number;
  recordedAt: string;
  lat: number;
  lng: number;
  workState: string;
  appState: string;
  transportMode: string;
  taskId: string | null;
  duplicate: boolean;
};
type QueueRow = {
  eventId: string;
  sequenceNo: number;
  status: string;
  lat?: number | string | null;
  lng?: number | string | null;
  recordedAt?: string;
  retryCount?: number;
};
type Entry = {
  seq: number;
  at: string;
  scenario: string;
  caller: string;
  method?: string;
  host?: string;
  path?: string;
  status?: number | string;
  positions?: Position[];
  sos?: {
    clientEventId: string;
    idempotencyKey: string | null;
    originalTriggeredAt: string;
    eventNo: string;
    duplicate: boolean;
  };
  fact?: string;
  state?: string;
  label?: string;
  rows?: QueueRow[];
  mark?: string;
  [key: string]: unknown;
};
type Result = {
  passed: boolean;
  problems: string[];
  facts: Record<string, unknown>;
};
type Receipt = {
  passed: boolean;
  scenarios: (Result & {
    scenario: string;
    emulator: string;
    requests: string;
  })[];
  wholeRun: { problems: string[]; [key: string]: unknown };
  observations: Record<string, unknown>;
  unverified: Record<string, string>;
  [key: string]: unknown;
};
interface LocalServiceModule {
  API_HOST: string;
  REFUSED_HOSTS: string[];
  DRIVER: { driverId: string; vehicleId: string; activationToken: string };
  TASK: { taskId: string; orderId: string };
  SCENARIOS: Record<string, { acceptance: string }>;
  createLocalService(options?: { now?: () => Date }): {
    log: Entry[];
    handlePublic: http.RequestListener;
    handleControl: http.RequestListener;
  };
  checkScenario(name: string, log: Entry[]): Result;
  checkRun(log: Entry[]): { problems: string[] };
  buildReceipt(input: {
    build: object;
    steps: Record<string, string>;
    log: Entry[];
  }): Receipt;
  readQueue(file: string): Promise<QueueRow[]>;
}

const ROOT = path.resolve(__dirname, "../../..");
const CHECK = "tests/e2e/driver-native-android-lifecycle";
const WORKFLOW = ".github/workflows/driver-android-lifecycle-emulator.yml";
const QUEUE_SOURCE = "apps/driver-app/lib/driver-location-offline-queue.ts";
/** The one phones get; the web App loads driver-fetch.ts. */
const FETCH_SOURCE = "apps/driver-app/lib/driver-fetch.native.ts";
const QUEUE_FILE = "drts-driver-location-queue.db";
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

const load = createRequire(import.meta.url);
const ts = load("typescript") as typeof import("typescript");
// Not a dependency of the workspace itself; eslint brings it.
const yaml = createRequire(load.resolve("eslint/package.json"))("js-yaml") as {
  load(text: string): any;
  loadAll(text: string): any[];
};

const {
  API_HOST,
  REFUSED_HOSTS,
  DRIVER,
  TASK,
  SCENARIOS,
  createLocalService,
  checkScenario,
  checkRun,
  buildReceipt,
  readQueue,
} = (await import(
  `../../e2e/driver-native-android-lifecycle/local-service.mjs` as string
)) as LocalServiceModule;
const NAMES = Object.keys(SCENARIOS);

const work = mkdtempSync(path.join(tmpdir(), "driver-android-lifecycle-"));
const closing: (() => unknown)[] = [
  () => rmSync(work, { recursive: true, force: true }),
];
afterAll(() => closing.reverse().forEach((close) => close()));

/* ------------------------------------------------------- the service, served */

async function serve(now: () => Date) {
  const service = createLocalService({ now });
  const listen = async (handler: http.RequestListener) => {
    const server = http.createServer(handler);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    closing.push(
      () => server.closeAllConnections(),
      () => server.close(),
    );
    return (server.address() as AddressInfo).port;
  };
  const publicPort = await listen(service.handlePublic);
  const controlPort = await listen(service.handleControl);

  /** Rejects when the connection ends without an answer, as `fetch` does. */
  const send = (
    port: number,
    method: string,
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const request = http.request(
        { host: "127.0.0.1", port, method, path: url, headers },
        (response) => {
          let text = "";
          response.on("data", (data) => (text += data));
          response.on("end", () =>
            resolve({
              status: response.statusCode!,
              body: text ? JSON.parse(text) : null,
            }),
          );
        },
      );
      request.on("error", reject);
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
  return {
    log: service.log,
    app: (
      method: string,
      url: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => send(publicPort, method, url, body, { Host: API_HOST, ...headers }),
    control: async (action: string, body?: unknown) =>
      (await send(controlPort, body ? "POST" : "GET", `/${action}`, body)).body,
  };
}

/* -------------------------------------------------- a phone with the App on it */

type QueueModule = {
  initializeDriverLocationOfflineQueue(): Promise<void>;
  enqueueDriverLocationEvent(draft: object): Promise<unknown>;
  flushDriverLocationQueue(): Promise<void>;
  __setDriverLocationQueueNowProviderForTests(now: () => Date): void;
};
/** One of the App's own source files, with what it imports given here. */
function appModule<T>(file: string, modules: Record<string, unknown> = {}) {
  const code = ts.transpileModule(read(file), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const module = { exports: {} as T };
  // No timer of its own: the phone below decides when the App looks again.
  new Function("require", "module", "exports", "setInterval", code)(
    (id: string) => modules[id],
    module,
    module.exports,
    () => 0,
  );
  return module.exports;
}

type FetchModule = {
  driverClientOptions: Pick<ApiClientConfig, "fetch" | "timeout">;
};
/** What the App uses of expo/fetch. Rejects when no answer comes. */
type ExpoFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  status: number;
  statusText: string;
  headers: Headers;
  text(): Promise<string>;
}>;

/**
 * The App's own queue code in a process of its own: `end` forgets everything
 * except the database file, as the end of an Android process does. Its requests
 * go through the App's own fetch for phones, down to `expoFetch`.
 */
function startApp(
  directory: string,
  now: () => Date,
  expoFetch: ExpoFetch,
  accessToken = "",
) {
  let database: DatabaseSync | null = null;
  const driverFetch = appModule<FetchModule>(FETCH_SOURCE, {
    "expo/fetch": { fetch: expoFetch },
  });
  const client = createDriverBearerClient(
    `https://${API_HOST}`,
    accessToken,
    driverFetch.driverClientOptions,
  );
  const modules: Record<string, unknown> = {
    "./driver-fetch": driverFetch,
    "expo-sqlite": {
      async openDatabaseAsync(name: string) {
        const open = new DatabaseSync(path.join(directory, name));
        database = open;
        const all = (sql: string, values: SQLInputValue[] = []) =>
          open.prepare(sql).all(...values);
        return {
          execAsync: async (sql: string) => open.exec(sql),
          runAsync: async (sql: string, values: SQLInputValue[] = []) =>
            open.prepare(sql).run(...values),
          getFirstAsync: async (sql: string, values: SQLInputValue[] = []) =>
            all(sql, values)[0] ?? null,
          getAllAsync: async (sql: string, values: SQLInputValue[] = []) =>
            all(sql, values),
        };
      },
    },
    "@/lib/api-client": {
      getDriverClient: () => client,
      getDriverDeviceId: async () => "sim-device-1",
      getDriverId: () => DRIVER.driverId,
      recoverDriverSessionFromApiError: async () => false,
      formatDriverError: String,
    },
  };
  const queue = appModule<QueueModule>(QUEUE_SOURCE, modules);
  queue.__setDriverLocationQueueNowProviderForTests(now);
  return { client, queue, end: () => database?.close() };
}

/** Plays the steps of run-emulator.sh, in the same order, on that phone. */
async function playRun() {
  let clock = Date.parse("2026-12-25T08:00:00.000Z");
  const now = () => new Date(clock);
  const pass = (seconds: number) => {
    clock += seconds * 1000;
  };
  const service = await serve(now);
  const { app: request, control, log } = service;
  const directory = mkdtempSync(path.join(work, "phone-"));

  let online = true;
  const expoFetch: ExpoFetch = async (url, { method, headers, body }) => {
    if (!online) throw new Error("Unable to resolve host");
    const { pathname, search } = new URL(url);
    const reply = await request(
      method,
      pathname + search,
      body ? JSON.parse(body) : undefined,
      headers,
    );
    return {
      status: reply.status,
      statusText: "",
      headers: new Headers({ "Content-Type": "application/json" }),
      text: async () => JSON.stringify(reply.body),
    };
  };
  let accessToken = "";
  let processId = 1000;
  const start = () => {
    processId += 1;
    return startApp(directory, now, expoFetch, accessToken);
  };
  let app!: ReturnType<typeof startApp>;

  const fact = (body: object) => control("fact", body);
  const appIs = (state: string, more: object = {}) =>
    fact({ fact: "app", state, processId: String(processId), ...more });
  const queue = async (label: string) =>
    fact({
      fact: "queue",
      label,
      rows: await readQueue(path.join(directory, QUEUE_FILE)),
    });
  const network = async (state: "offline" | "online") => {
    online = state === "online";
    await fact({ fact: "network", state });
  };
  let place = { lat: 0, lng: 0 };
  const move = async () => {
    place = await control("move");
    pass(5);
  };
  /** One position, as the App's background task records it. */
  const position = async (
    workState: "available" | "on_trip",
    recordedAt = now().toISOString(),
  ) => {
    await app.queue.enqueueDriverLocationEvent({
      taskId: workState === "on_trip" ? TASK.taskId : null,
      recordedAt,
      lat: place.lat + 0.0001,
      lng: place.lng - 0.0001,
      accuracyM: 20,
      workState,
      appState: "background",
      transportMode: "background",
      networkType: "unknown",
    });
    await app.queue.flushDriverLocationQueue();
    pass(20);
  };
  const drive = async (workState: "available" | "on_trip", places: number) => {
    for (let i = 0; i < places; i += 1) {
      await move();
      await position(workState);
    }
  };
  /** The App in front looks for due positions every 10 seconds. */
  const wait = async (seconds: number) => {
    for (let i = 0; i < seconds; i += 10) {
      pass(10);
      await app.queue.flushDriverLocationQueue();
    }
  };
  const endBySystem = async () => {
    app.end();
    await appIs("ended_by_system", {
      reported: true,
      restartedByAndroid: false,
    });
    pass(5);
  };
  const reopen = async () => {
    await appIs("opening");
    app = start();
    pass(3);
    await app.queue.initializeDriverLocationOfflineQueue();
    await appIs("reopened");
    await control("mark/home_shown");
  };

  await control("scenario/background_permission_missing");
  await fact({ fact: "permission", foreground: true, background: false });
  await move();
  const session = (
    await request("POST", "/api/auth/driver/device/register", {
      activationToken: DRIVER.activationToken,
      deviceId: "sim-device-1",
      deviceLabel: "sim",
    })
  ).body.data;
  accessToken = session.accessToken;
  app = start();
  await app.client.listShifts(DRIVER.driverId);
  await control("mark/gate_shown");
  await control("mark/clock_in_tapped");

  await control("scenario/on_duty");
  await fact({ fact: "permission", foreground: true, background: true });
  await app.client.clockIn({
    driverId: DRIVER.driverId,
    vehicleId: DRIVER.vehicleId,
  });
  await control("mark/on_duty_shown");
  await drive("available", 1);

  await control("scenario/background_on_duty");
  await appIs("background", { foregroundService: true });
  await drive("available", 3);
  await appIs("front");

  await control("scenario/observe_on_duty_after_returning");
  await drive("available", 2);

  await control("scenario/background_on_trip");
  await drive("on_trip", 1);
  await appIs("background", { foregroundService: true });
  await drive("on_trip", 4);
  await appIs("front");

  await control("scenario/offline_in_background");
  await appIs("background", { foregroundService: true });
  await network("offline");
  await drive("on_trip", 3);
  await queue("offline");
  await network("online");
  await drive("on_trip", 8);

  await control("scenario/response_lost");
  await drive("on_trip", 1);
  await control("lose/positions");
  await drive("on_trip", 1);
  await wait(30);

  await control("scenario/system_ended_offline");
  await network("offline");
  await drive("on_trip", 2);
  await queue("before_end");
  await appIs("background", { foregroundService: true });
  await endBySystem();
  await reopen();
  await queue("after_reopen");
  await network("online");
  await wait(320);

  await control("scenario/force_stopped");
  await network("offline");
  await drive("on_trip", 2);
  await queue("before_stop");
  await appIs("front");
  app.end();
  await appIs("force_stopped", { stopped: true });
  await network("online");
  await move();
  pass(40);
  await move();
  // Android goes on without the App, and hands it the last place on opening.
  const lastKnown = now().toISOString();
  pass(40);
  await reopen();
  await position("on_trip", lastKnown);
  await drive("on_trip", 1);
  await wait(320);

  await control("scenario/sos_offline");
  await network("offline");
  const id = randomUUID();
  const sos: SubmitDriverSosEventCommand = {
    clientEventId: id,
    orderId: TASK.orderId,
    taskId: TASK.taskId,
    eventType: null,
    severity: null,
    description: "",
    location: null,
    originalTriggeredAt: now().toISOString(),
    offlineAtTrigger: true,
  };
  const sendSos = () =>
    app.client.submitDriverSosEvent(sos, {
      headers: { "Idempotency-Key": id, "X-Request-Id": id },
    });
  await expect(sendSos()).rejects.toThrow("Network request failed");
  await control("mark/sos_waiting_shown");
  await appIs("background", { foregroundService: true });
  await endBySystem();
  await reopen();
  await control("mark/sos_still_waiting_shown");
  await control("lose/sos");
  await network("online");
  await expect(sendSos()).rejects.toThrow("Network request failed");
  pass(15);
  const answer = await sendSos();
  expect(answer.event.eventNo).toBe("SIM-SOS-0001");
  await control("mark/sos_delivered_shown");

  await control("scenario/finish");
  await wait(320);
  await queue("final");
  return structuredClone(log);
}

const BUILD = {
  commit: "0".repeat(40),
  android: { release: "13", api: "33", fingerprint: "sim/fingerprint" },
  app: { apkSha256: "1".repeat(64), bundleSha256: "2".repeat(64) },
};
const allPassed = () =>
  Object.fromEntries(NAMES.map((name) => [name, "passed"]));
const receiptOf = (log: Entry[], steps = allPassed(), build: object = BUILD) =>
  buildReceipt({ build, steps, log });

let good: Entry[];
beforeAll(async () => {
  good = await playRun();
}, 60_000);

/* --------------------------------------------------------------- the judge */

describe("a complete run", () => {
  it("passes every scenario, with what was seen", () => {
    const receipt = receiptOf(good);
    expect(
      receipt.scenarios.flatMap(({ scenario, problems }) =>
        problems.map((problem) => `${scenario}: ${problem}`),
      ),
    ).toEqual([]);
    expect(receipt.wholeRun.problems).toEqual([]);
    expect(receipt.passed).toBe(true);
    const facts = Object.fromEntries(
      receipt.scenarios.map(({ scenario, facts }) => [scenario, facts]),
    );
    expect(facts).toMatchObject({
      background_permission_missing: { clockInRequests: 0 },
      background_on_duty: { places: 3, positions: 3 },
      background_on_trip: { places: 4, positions: 4 },
      offline_in_background: { queuedOffline: 3 },
      response_lost: { positionsWithLostAnswer: 1 },
      system_ended_offline: {
        queuedBeforeTheEnd: 2,
        stillQueuedAfterOpening: 2,
      },
      force_stopped: {
        queuedBeforeTheStop: 2,
        placesPassedWhileStopped: 2,
        requestsWhileStopped: 0,
        positionsWhileStopped: 0,
        sentAndroidsLastKnownPlaceOnOpening: true,
      },
      sos_offline: { requests: 2, cases: 1 },
    });
    // The App's own waiting times let a newer position overtake older ones.
    expect(facts.offline_in_background!.arrivedAfterANewerOne).toBeGreaterThan(
      0,
    );
  });

  it("never claims more than an emulator can show", () => {
    const receipt = receiptOf(good);
    expect(receipt.unverified).toEqual({
      physicalPhone: "unverified",
      productionSigning: "unverified",
      pushNotifications: "unverified",
      iosLifecycle: "unverified",
    });
    expect(receipt).toMatchObject({
      task: "SR-LIVE-DRIVER-001-DEV-4",
      parentTask: "SR-LIVE-DRIVER-001",
      environment: expect.stringContaining("emulator"),
      build: BUILD,
    });
    const stopped = receipt.scenarios.find(
      ({ scenario }) => scenario === "force_stopped",
    )!;
    expect(stopped.facts.statement).toMatch(
      /^Android does not run an App after a forced stop\. The App recorded and sent no position /,
    );
  });

  it.each([
    "commit",
    "android.release",
    "android.api",
    "android.fingerprint",
    "app.apkSha256",
    "app.bundleSha256",
  ])("needs to know %s", (key) => {
    const build = structuredClone(BUILD) as any;
    const [group, name] = key.split(".") as [string, string | undefined];
    if (name) build[group][name] = "";
    else delete build[group];
    const receipt = receiptOf(good, allPassed(), build);
    expect(receipt.passed).toBe(false);
    expect(receipt.wholeRun.problems).toEqual([
      `the receipt does not know ${key}`,
    ]);
  });
});

describe("a scenario that was not run", () => {
  it.each(NAMES)("fails the receipt: %s", (name) => {
    const steps: Record<string, string> = allPassed();
    delete steps[name];
    const log = good.filter((entry) => entry.scenario !== name);
    const receipt = receiptOf(log, steps);
    expect(receipt.passed).toBe(false);
    expect(
      receipt.scenarios.find(({ scenario }) => scenario === name),
    ).toMatchObject({
      passed: false,
      emulator: "not_run",
      requests: "failed",
      problems: ["was not run"],
    });
  });
});

describe("the emulator and the requests must agree", () => {
  it.each(NAMES)("%s: a failed screen is not saved by the requests", (name) => {
    const receipt = receiptOf(good, { ...allPassed(), [name]: "failed" });
    expect(receipt.passed).toBe(false);
    expect(receipt.scenarios.filter(({ passed }) => !passed)).toMatchObject([
      { scenario: name, emulator: "failed", requests: "passed" },
    ]);
  });

  it.each(NAMES)("%s: a good screen is not enough without requests", (name) => {
    const log = good.filter(
      (entry) => entry.scenario !== name || entry.caller !== "app",
    );
    const receipt = receiptOf(log);
    expect(receipt.passed).toBe(false);
    expect(
      receipt.scenarios.find(({ scenario }) => scenario === name),
    ).toMatchObject({ passed: false, emulator: "passed", requests: "failed" });
  });
});

/** The good log with one thing changed. */
type Change = (log: Entry[], own: Entry[]) => Entry[] | void;
const LOCATIONS = "/api/driver/location-heartbeats/batch";
const batches = (log: Entry[]) =>
  log.filter((entry) => entry.path === LOCATIONS && entry.positions);
const facts = (log: Entry[], state: string) =>
  log.filter((entry) => entry.state === state);
const marked = (log: Entry[], mark: string) =>
  log.find((entry) => entry.mark === mark)!;
const without = (log: Entry[], ...gone: Entry[]) =>
  log.filter((entry) => !gone.includes(entry));
const last = (log: Entry[], match: (entry: Entry) => unknown) =>
  log.filter(match).at(-1)!;
const later = (at: string, seconds: number) =>
  new Date(Date.parse(at) + seconds * 1000).toISOString();
/** Moves an entry behind another one, as if it had happened then. */
function moveBehind(log: Entry[], entry: Entry, target: Entry) {
  const rest = without(log, entry);
  rest.splice(rest.indexOf(target) + 1, 0, { ...entry, at: target.at });
  return rest.map((item, i) => ({ ...item, seq: i + 1 }));
}
/** Every delivery of these positions is gone. */
const never = (log: Entry[], ids: string[]) => {
  for (const entry of batches(log))
    entry.positions = entry.positions!.filter(
      ({ eventId }) => !ids.includes(eventId),
    );
};
/** The place Android remembered from while the App was stopped. */
const remembered = (own: Entry[]) => {
  const from = facts(own, "force_stopped")[0]!.at;
  const until = facts(own, "opening")[0]!.at;
  return batches(own)
    .flatMap((entry) => entry.positions!)
    .find((item) => item.recordedAt > from && item.recordedAt < until)!;
};
const queued = (own: Entry[], label: string) =>
  own.find((entry) => entry.label === label)!.rows!;
const app = (entry: Partial<Entry>): Entry =>
  ({
    caller: "app",
    host: API_HOST,
    method: "GET",
    status: 200,
    ...entry,
  }) as Entry;
function insertBehind(log: Entry[], target: Entry, entry: Partial<Entry>) {
  const i = log.indexOf(target) + 1;
  const { at, scenario } = target;
  log.splice(i, 0, { at, scenario, ...entry } as Entry);
  return log.map((item, n) => ({ ...item, seq: n + 1 }));
}

const WRONG: [scenario: string, what: string, problem: string, Change][] = [
  // The driver without background location.
  [
    "background_permission_missing",
    "the permission was there",
    "missing or in the wrong order: Android reports no background permission",
    (_log, own) =>
      void (own.find((e) => e.fact === "permission")!.background = true),
  ],
  [
    "background_permission_missing",
    "the shift started",
    "the App started a shift without background location",
    (log, own) =>
      insertBehind(
        log,
        own.at(-1)!,
        app({ method: "POST", path: "/api/shift-attendance/clock-in" }),
      ),
  ],
  [
    "background_permission_missing",
    "the driver counted as available",
    "the App reported the driver as available 1 times",
    (log, own) =>
      insertBehind(
        log,
        own.at(-1)!,
        app({
          method: "POST",
          path: LOCATIONS,
          positions: structuredClone(batches(log)[0]!.positions!),
        }),
      ),
  ],
  [
    "background_permission_missing",
    "the screen did not say so",
    "missing or in the wrong order: the screen asked for background location",
    (log, own) => without(log, marked(own, "gate_shown")),
  ],
  [
    "background_permission_missing",
    "nobody tried",
    "missing or in the wrong order: the driver tried to go on duty anyway",
    (log, own) => without(log, marked(own, "clock_in_tapped")),
  ],
  // On duty.
  [
    "on_duty",
    "no position of an available driver",
    "missing or in the wrong order: a position of an available driver",
    (_log, own) =>
      void batches(own).forEach((e) =>
        e.positions!.forEach((p) => (p.workState = "on_trip")),
      ),
  ],
  [
    "on_duty",
    "the screen never showed the shift",
    "missing or in the wrong order: the screen showed the shift",
    (log, own) => without(log, marked(own, "on_duty_shown")),
  ],
  [
    "on_duty",
    "the permission was missing",
    "missing or in the wrong order: Android reports background permission",
    (_log, own) =>
      void (own.find((e) => e.fact === "permission")!.background = false),
  ],
  // Background.
  [
    "background_on_trip",
    "a place without a position",
    "nothing arrived from place 9 while the App was in the background",
    (_log, own) => never(own, [batches(own)[2]!.positions![0]!.eventId]),
  ],
  [
    "background_on_trip",
    "a position only arrived after the App was opened",
    "nothing arrived from place 11 while the App was in the background",
    (log, own) =>
      moveBehind(log, batches(own).at(-1)!, facts(own, "front")[0]!),
  ],
  [
    "background_on_trip",
    "a position marked as foreground",
    "positions not marked as background: ",
    (_log, own) =>
      void (batches(own)[2]!.positions![0]!.appState = "foreground"),
  ],
  [
    "background_on_trip",
    "a position sent the foreground way",
    "positions not marked as background: ",
    (_log, own) =>
      void (batches(own)[2]!.positions![0]!.transportMode = "foreground"),
  ],
  [
    "background_on_trip",
    "a position without the trip",
    "positions with another work state or job: ",
    (_log, own) => void (batches(own)[2]!.positions![0]!.taskId = null),
  ],
  [
    "background_on_duty",
    "a position with another work state",
    "positions with another work state or job: ",
    (_log, own) => void (batches(own)[1]!.positions![0]!.workState = "on_trip"),
  ],
  [
    "background_on_trip",
    "too few places",
    "the emulator moved 3 times in the background, not 4",
    (log, own) => without(log, own.filter((e) => e.fact === "point")[1]!),
  ],
  [
    "background_on_duty",
    "too few places",
    "the emulator moved 2 times in the background, not 3",
    (log, own) => without(log, own.filter((e) => e.fact === "point")[1]!),
  ],
  [
    "background_on_trip",
    "no location service",
    "Android does not list the App's location service",
    (_log, own) =>
      void (facts(own, "background")[0]!.foregroundService = false),
  ],
  [
    "background_on_trip",
    "places in the wrong order",
    ", after place ",
    (_log, own) => {
      const [first, second] = batches(own)
        .slice(1)
        .map((e) => e.positions![0]!);
      [first!.lng, second!.lng] = [second!.lng, first!.lng];
    },
  ],
  // Offline in the background.
  [
    "offline_in_background",
    "a position lost",
    "positions recorded offline never arrived: ",
    (log, own) => never(log, [queued(own, "offline")[1]!.eventId]),
  ],
  [
    "offline_in_background",
    "a position counted twice",
    "positions recorded offline counted more or less than once: ",
    (log, own) => {
      const id = queued(own, "offline")[0]!.eventId;
      const entry = batches(log).find((e) =>
        e.positions!.some((p) => p.eventId === id),
      )!;
      return insertBehind(log, entry, structuredClone({ ...entry }));
    },
  ],
  [
    "offline_in_background",
    "a request in the wrong order",
    "a request carried positions out of order",
    (log, own) => {
      const ids = queued(own, "offline").map((row) => row.eventId);
      const entries = batches(log).filter((e) =>
        e.positions!.some((p) => ids.includes(p.eventId)),
      );
      entries[0]!.positions = entries.flatMap((e) => e.positions!).reverse();
      for (const entry of entries.slice(1)) entry.positions = [];
    },
  ],
  [
    "offline_in_background",
    "recording times that go back",
    " was recorded before position ",
    (log, own) => {
      const id = queued(own, "offline")[2]!.eventId;
      for (const entry of batches(log))
        for (const item of entry.positions!)
          if (item.eventId === id)
            item.recordedAt = later(item.recordedAt, -120);
    },
  ],
  [
    "offline_in_background",
    "a position from somewhere else",
    " is not on the route",
    (log, own) => {
      const id = queued(own, "offline")[1]!.eventId;
      for (const entry of batches(log))
        for (const item of entry.positions!)
          if (item.eventId === id)
            Object.assign(item, { lat: 37.422, lng: -122.084 });
    },
  ],
  [
    "offline_in_background",
    "numbers that do not belong to the position",
    " does not carry its own sequence number",
    (log, own) => {
      const id = queued(own, "offline")[1]!.eventId;
      for (const entry of batches(log))
        for (const item of entry.positions!)
          if (item.eventId === id) item.deviceId = "another-device";
    },
  ],
  [
    "offline_in_background",
    "the phone kept fewer positions than places",
    "the phone held 2 positions for 3 places",
    (_log, own) => void queued(own, "offline").pop(),
  ],
  [
    "offline_in_background",
    "a place nobody recorded",
    "passed offline",
    (log, own) => {
      const [first, second] = queued(own, "offline").map((row) => row.eventId);
      const positions = batches(log).flatMap((e) => e.positions!);
      const { lat, lng } = positions.find((p) => p.eventId === second)!;
      for (const item of positions)
        if (item.eventId === first) Object.assign(item, { lat, lng });
    },
  ],
  [
    "offline_in_background",
    "the network was there all along",
    "the App reached the service while the network was off: /api/driver/tasks",
    (log, own) =>
      insertBehind(
        log,
        facts(own, "offline")[0]!,
        app({ path: "/api/driver/tasks" }),
      ),
  ],
  [
    "offline_in_background",
    "too few places offline",
    "the emulator moved less than 3 times offline",
    (log, own) => without(log, own.filter((e) => e.fact === "point")[0]!),
  ],
  [
    "offline_in_background",
    "the driver opened the App",
    "the App was opened, so this does not show the background",
    (log, own) =>
      insertBehind(log, facts(own, "online")[0]!, {
        caller: "script",
        fact: "app",
        state: "front",
      }),
  ],
  [
    "offline_in_background",
    "the App never left the screen",
    "missing or in the wrong order: the App went to the background",
    (log, own) => without(log, facts(own, "background")[0]!),
  ],
  [
    "offline_in_background",
    "the network was never off",
    "missing or in the wrong order: the network was switched off",
    (log, own) => without(log, facts(own, "offline")[0]!),
  ],
  [
    "offline_in_background",
    "the network never came back",
    "missing or in the wrong order: the network was switched on again",
    (log, own) => without(log, facts(own, "online")[0]!),
  ],
  // A lost answer.
  [
    "response_lost",
    "no answer was lost",
    "no answer was lost, so nothing was tested",
    (_log, own) => void batches(own).forEach((e) => (e.status = 200)),
  ],
  [
    "response_lost",
    "never sent again",
    " was not sent again",
    (log, own) => {
      const lost = batches(own).find((e) => e.status !== 200)!;
      return without(
        log,
        ...batches(log).filter(
          (e) =>
            e.seq > lost.seq &&
            e.positions!.some((p) => p.eventId === lost.positions![0]!.eventId),
        ),
      );
    },
  ],
  [
    "response_lost",
    "sent again at once by the network library",
    " came again too soon to be the App's own retry",
    (_log, own) => {
      const i = batches(own).findIndex((e) => e.status !== 200);
      batches(own)[i + 1]!.at = later(batches(own)[i]!.at, 1);
    },
  ],
  [
    "response_lost",
    "sent again with other content",
    " was sent again with other content",
    (_log, own) => {
      const i = batches(own).findIndex((e) => e.status !== 200);
      batches(own)[i + 1]!.positions![0]!.lat += 0.0001;
    },
  ],
  [
    "response_lost",
    "counted twice",
    " was counted again",
    (_log, own) => {
      const i = batches(own).findIndex((e) => e.status !== 200);
      batches(own)[i + 1]!.positions![0]!.duplicate = false;
    },
  ],
  [
    "response_lost",
    "sent again under another number",
    "the same position came under another eventId: ",
    (log, own) => {
      const lost = batches(own).find((e) => e.status !== 200)!;
      const item = lost.positions![0]!;
      return insertBehind(
        log,
        own.at(-1)!,
        app({
          method: "POST",
          path: LOCATIONS,
          positions: [
            {
              ...item,
              eventId: `${item.eventId}9`,
              sequenceNo: item.sequenceNo * 10 + 9,
            },
          ],
        }),
      );
    },
  ],
  // Ended by the system.
  [
    "system_ended_offline",
    "the phone forgot a position",
    "positions gone from the phone after the end: ",
    (_log, own) => void queued(own, "after_reopen").shift(),
  ],
  [
    "system_ended_offline",
    "a position never arrived",
    "positions waiting before the end never arrived: ",
    (log, own) => never(log, [queued(own, "before_end")[0]!.eventId]),
  ],
  [
    "system_ended_offline",
    "too few were waiting",
    "fewer than 2 positions were waiting",
    (_log, own) => void queued(own, "before_end").pop(),
  ],
  [
    "system_ended_offline",
    "Android did not report the end",
    "missing or in the wrong order: Android reported the end of the process",
    (_log, own) => void (facts(own, "ended_by_system")[0]!.reported = false),
  ],
  [
    "system_ended_offline",
    "the process never ended",
    "the App still has the process it had before",
    (_log, own) =>
      void (facts(own, "reopened")[0]!.processId = facts(
        own,
        "ended_by_system",
      )[0]!.processId),
  ],
  [
    "system_ended_offline",
    "another process ended",
    "the process that ended is not the one that was running",
    (_log, own) => void (facts(own, "background")[0]!.processId = "77"),
  ],
  [
    "system_ended_offline",
    "the network was back too early",
    "the network was back before the App was opened again",
    (log, own) =>
      moveBehind(
        log,
        facts(own, "online")[0]!,
        facts(own, "ended_by_system")[0]!,
      ),
  ],
  [
    "system_ended_offline",
    "the driver had to sign in again",
    "missing or in the wrong order: the App showed its home",
    (log, own) => without(log, marked(own, "home_shown")),
  ],
  // Stopped by force.
  [
    "force_stopped",
    "a request while stopped",
    "the App sent 1 requests while it was stopped",
    (log, own) =>
      insertBehind(
        log,
        facts(own, "online")[0]!,
        app({ path: "/api/driver/tasks" }),
      ),
  ],
  [
    "force_stopped",
    "a position from while it was stopped",
    "2 positions claim to be from while the App was stopped",
    (_log, own) => {
      const stopped = facts(own, "force_stopped")[0]!;
      batches(own).at(-1)!.positions![0]!.recordedAt = later(stopped.at, 30);
    },
  ],
  [
    "force_stopped",
    "a position from the first place passed while it was stopped",
    "1 positions claim to be from while the App was stopped",
    (_log, own) => {
      const first = facts(own, "force_stopped")[0]!.seq;
      const passed = own.filter((e) => e.fact === "point" && e.seq > first)[0]!;
      Object.assign(remembered(own), { lat: passed.lat, lng: passed.lng });
    },
  ],
  [
    "force_stopped",
    "two times for the last place",
    "2 positions claim to be from while the App was stopped",
    (log, own) => {
      const known = remembered(own);
      const again = {
        ...known,
        eventId: `${known.deviceId}:0`,
        recordedAt: later(known.recordedAt, 10),
      };
      const request = batches(own).find((e) => e.positions!.includes(known))!;
      return insertBehind(log, facts(own, "reopened")[0]!, {
        ...request,
        positions: [again],
      });
    },
  ],
  [
    "force_stopped",
    "a position from the last place before the phone was there",
    "1 positions claim to be from while the App was stopped",
    (_log, own) => {
      const known = remembered(own);
      known.recordedAt = later(known.recordedAt, -30);
    },
  ],
  [
    "force_stopped",
    "Android does not list it as stopped",
    "missing or in the wrong order: Android reports the App as stopped",
    (_log, own) => void (facts(own, "force_stopped")[0]!.stopped = false),
  ],
  [
    "force_stopped",
    "the emulator stood still",
    "the emulator did not move with the network on while the App was stopped",
    (log, own) => without(log, own.filter((e) => e.fact === "point")[2]!),
  ],
  [
    "force_stopped",
    "nothing was waiting",
    "nothing was waiting when the App was stopped",
    (_log, own) => void queued(own, "before_stop").splice(0),
  ],
  [
    "force_stopped",
    "a waiting position never arrived",
    "positions waiting before the stop never arrived: ",
    (log, own) => never(log, [queued(own, "before_stop")[0]!.eventId]),
  ],
  [
    "force_stopped",
    "one of the two offline moves before stop had no queued position",
    "no queued position from place ",
    (log, own) => {
      const removed = queued(own, "before_stop").pop()!;
      never(log, [removed.eventId]);
    },
  ],
  [
    "force_stopped",
    "missing latitude in both before_stop queue and delivered batch",
    "queued positions before the stop had invalid coordinates: ",
    (log, own) => {
      const rows = queued(own, "before_stop");
      const ids = rows.map((row) => row.eventId);
      for (const row of rows) row.lat = null;
      for (const entry of batches(log))
        for (const item of entry.positions!)
          if (ids.includes(item.eventId)) delete (item as any).lat;
    },
  ],
  [
    "force_stopped",
    "non-finite or string or out-of-range coordinates in before_stop queue",
    "queued positions before the stop had invalid coordinates: ",
    (_log, own) => {
      const rows = queued(own, "before_stop");
      rows[0]!.lat = "25.033";
      rows[1]!.lng = 181;
    },
  ],
  [
    "force_stopped",
    "non-finite coordinates in before_stop queue (NaN/Infinity)",
    "queued positions before the stop had invalid coordinates: ",
    (_log, own) => {
      const rows = queued(own, "before_stop");
      rows[0]!.lat = Number.NaN;
      rows[1]!.lng = Number.POSITIVE_INFINITY;
    },
  ],
  [
    "force_stopped",
    "second queued row lng overwritten with first row lng while POST stays normal",
    "no queued position from place ",
    (_log, own) => {
      const [first, second] = queued(own, "before_stop");
      if (typeof first?.lng !== "number" || typeof second?.lng !== "number")
        throw new Error("Expected two numeric longitudes before the stop");
      expect(second.lng).not.toBe(first.lng);
      second.lng = first.lng;
    },
  ],
  [
    "force_stopped",
    "delivered POST for second eventId altered to first row coordinates",
    "positions delivered after the stop did not match the phone's queue: ",
    (log, own) => {
      const rows = queued(own, "before_stop");
      const firstId = rows[0]!.eventId;
      const secondId = rows[1]!.eventId;
      const positions = batches(log).flatMap((entry) => entry.positions!);
      const firstPos = positions.find((p) => p.eventId === firstId)!;
      for (const item of positions)
        if (item.eventId === secondId) {
          item.lat = firstPos.lat;
          item.lng = firstPos.lng;
        }
    },
  ],
  [
    "force_stopped",
    "duplicate eventId in before_stop queue",
    "duplicate eventId in the phone's queue before the stop",
    (_log, own) => {
      const rows = queued(own, "before_stop");
      rows.push(structuredClone(rows[0]!));
    },
  ],
  [
    "force_stopped",
    "stale earlier-scenario row masquerading as the second offline move",
    "no queued position from place ",
    (_log, own) => {
      const rows = queued(own, "before_stop");
      rows[1]!.recordedAt = later(facts(own, "offline")[0]!.at, -120);
    },
  ],
  [
    "force_stopped",
    "second offline move delivered before reopening",
    "was delivered before the App was opened again",
    (log, own) => {
      const id = queued(own, "before_stop")[1]!.eventId;
      const entry = batches(log).find((e) =>
        e.positions!.some((p) => p.eventId === id),
      )!;
      const target = facts(own, "before_stop")[0] ?? own.find((e) => e.label === "before_stop")!;
      return moveBehind(log, entry, target);
    },
  ],
  [
    "offline_in_background",
    "a delivered position missing latitude",
    "passed offline",
    (log, own) => {
      const id = queued(own, "offline")[1]!.eventId;
      for (const entry of batches(log))
        for (const item of entry.positions!)
          if (item.eventId === id) delete (item as any).lat;
    },
  ],
  [
    "force_stopped",
    "only one offline move happened before stop",
    "the emulator moved 1 times offline before the stop, not 2",
    (log, own) => {
      const firstPoint = own.find((e) => e.fact === "point")!;
      return without(log, firstPoint);
    },
  ],
  [
    "force_stopped",
    "nothing new after opening",
    "no new position after the App was opened again",
    (_log, own) => {
      const opened = facts(own, "reopened")[0]!;
      never(
        own,
        batches(own)
          .flatMap((e) => e.positions!)
          .filter((p) => p.recordedAt >= opened.at)
          .map((p) => p.eventId),
      );
    },
  ],
  // SOS.
  [
    "sos_offline",
    "the screen did not say it was waiting",
    "missing or in the wrong order: the screen said the SOS has not arrived",
    (log, own) => without(log, marked(own, "sos_waiting_shown")),
  ],
  [
    "sos_offline",
    "the screen forgot it after opening",
    "missing or in the wrong order: after opening, the screen still said it has not arrived",
    (log, own) => without(log, marked(own, "sos_still_waiting_shown")),
  ],
  [
    "sos_offline",
    "the screen said delivered before the answer",
    "missing or in the wrong order: the screen said it has arrived, with the case number",
    (log, own) =>
      moveBehind(
        log,
        marked(own, "sos_delivered_shown"),
        marked(own, "sos_still_waiting_shown"),
      ),
  ],
  [
    "sos_offline",
    "the network was back too early",
    "the network was back before the App was opened again",
    (log, own) =>
      moveBehind(
        log,
        facts(own, "online")[0]!,
        facts(own, "ended_by_system")[0]!,
      ),
  ],
  [
    "sos_offline",
    "two cases",
    "2 cases were opened instead of 1",
    (_log, own) => void (last(own, (e) => e.sos).sos!.duplicate = false),
  ],
  [
    "sos_offline",
    "a second number",
    "the SOS was sent under more than one number",
    (_log, own) => void (last(own, (e) => e.sos).sos!.clientEventId = "other"),
  ],
  [
    "sos_offline",
    "another idempotency key",
    "an SOS request had another idempotency key",
    (_log, own) => void (last(own, (e) => e.sos).sos!.idempotencyKey = "other"),
  ],
  [
    "sos_offline",
    "no answer was lost",
    "the first answer was not lost",
    (_log, own) => void (own.find((e) => e.sos)!.status = 200),
  ],
  [
    "sos_offline",
    "never answered",
    "no SOS was answered",
    (log, own) =>
      without(
        log,
        last(own, (e) => e.sos),
      ),
  ],
  [
    "sos_offline",
    "sent again at once by the network library",
    "the SOS came again too soon to be the App's own retry",
    (_log, own) =>
      void (last(own, (e) => e.sos).at = later(own.find((e) => e.sos)!.at, 1)),
  ],
  [
    "sos_offline",
    "an SOS made after opening",
    "the SOS that arrived is not the one sent offline",
    (_log, own) =>
      own.forEach((e) => {
        if (e.sos)
          e.sos.originalTriggeredAt = later(facts(own, "reopened")[0]!.at, 5);
      }),
  ],
];

describe("a run that went wrong", () => {
  it.each(WRONG)("%s: %s", (name, _what, problem, change) => {
    expect(checkScenario(name, good).problems).toEqual([]);
    const log = structuredClone(good);
    const changed =
      change(
        log,
        log.filter((entry) => entry.scenario === name),
      ) || log;
    const { passed, problems } = checkScenario(name, changed);
    expect(problems.join("\n")).toContain(problem);
    expect(passed).toBe(false);
    expect(receiptOf(changed).passed).toBe(false);
  });

  const WHOLE: [what: string, problem: string, Change][] = [
    [
      "a position of no scenario was lost",
      "positions the App numbered never arrived: ",
      (log) => never(log, [batches(log)[4]!.positions![0]!.eventId]),
    ],
    [
      "a position was counted twice",
      "counted twice: ",
      (log) =>
        insertBehind(log, batches(log)[4]!, structuredClone(batches(log)[4]!)),
    ],
    [
      "the App gave up on a position",
      "positions the App gave up on: sim-device-1:1",
      (log) =>
        void last(log, (e) => e.label === "final").rows!.push({
          eventId: "sim-device-1:1",
          sequenceNo: 1,
          status: "failed_permanent",
        }),
    ],
    [
      "nobody looked at the phone at the end",
      "the phone's queue was not read at the end",
      (log) =>
        without(
          log,
          last(log, (e) => e.label === "final"),
        ),
    ],
    [
      "an SOS left this run",
      "requests to an address outside this run: POST api.smarttransport.tw/api/driver/sos-events",
      (log) =>
        insertBehind(log, log.at(-1)!, {
          caller: "outside",
          method: "POST",
          host: "api.smarttransport.tw",
          path: "/api/driver/sos-events",
          status: 421,
        }),
    ],
  ];
  it.each(WHOLE)("whole run: %s", (_what, problem, change) => {
    const log = structuredClone(good);
    const changed = change(log, log) || log;
    expect(checkRun(changed).problems).toEqual([
      expect.stringContaining(problem),
    ]);
    expect(receiptOf(changed).passed).toBe(false);
  });

  it("judges the background by what was recorded there", () => {
    const log = structuredClone(good);
    const own = log.filter((entry) => entry.scenario === "background_on_trip");
    const [before, first] = batches(own) as [Entry, Entry];
    // Still on the phone from the time in front, and sent along later.
    const [old] = structuredClone(before.positions!);
    old!.appState = old!.transportMode = "foreground";
    old!.workState = "available";
    before.positions = [];
    first.positions!.unshift(old!);
    expect(checkScenario("background_on_trip", log).problems).toEqual([]);
    old!.recordedAt = first.at;
    expect(checkScenario("background_on_trip", log).passed).toBe(false);
  });

  it("counts, after returning on duty, only positions of the places passed then", () => {
    const after = "observe_on_duty_after_returning";
    const observed = (log: Entry[]) =>
      receiptOf(log).observations.onDutyAfterReturningToTheApp;
    expect(observed(good)).toEqual({ places: 2, positions: 2 });
    // As in run 51776338100: the App sent nothing from either place, only what
    // it still had from the background.
    const log = structuredClone(good);
    const earlier = batches(
      log.filter((entry) => entry.scenario === "background_on_duty"),
    ).slice(-2);
    const late = batches(log.filter((entry) => entry.scenario === after));
    late.forEach((entry, i) => {
      entry.positions = earlier[i]!.positions!;
      earlier[i]!.positions = [];
    });
    expect(observed(log)).toEqual({ places: 2, positions: 0 });
  });

  it("does not mind Android looking up the App's own link", () => {
    const log = insertBehind(structuredClone(good), good.at(-1)!, {});
    log.at(-1)!.caller = "outside";
    Object.assign(log.at(-1)!, {
      method: "GET",
      host: "api.smarttransport.tw",
      path: "/.well-known/assetlinks.json",
    });
    expect(checkRun(log).problems).toEqual([]);
  });

  it("allows a legitimate leftover row from an earlier scenario in force_stopped before_stop queue", () => {
    const log = structuredClone(good);
    const earlierEntry = batches(
      log.filter((entry) => entry.scenario === "system_ended_offline"),
    )[0]!;
    const earlierPos = earlierEntry.positions![0]!;
    const own = log.filter((entry) => entry.scenario === "force_stopped");
    const beforeRows = queued(own, "before_stop");
    beforeRows.unshift({
      eventId: earlierPos.eventId,
      sequenceNo: earlierPos.sequenceNo,
      status: "failed_retryable",
      retryCount: 2,
      recordedAt: earlierPos.recordedAt,
      lat: earlierPos.lat,
      lng: earlierPos.lng,
    });
    const result = checkScenario("force_stopped", log);
    expect(result.problems).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.facts.sentAndroidsLastKnownPlaceOnOpening).toBe(true);
  });
});

/* ------------------------------------------------------------ the service */

describe("the simulated driver API", () => {
  let clock = Date.parse("2026-12-25T08:00:00.000Z");
  const now = () => new Date(clock);
  const signedIn = async () => {
    const service = await serve(now);
    const session = await service.app(
      "POST",
      "/api/auth/driver/device/register",
      { activationToken: DRIVER.activationToken, deviceId: "sim-device-1" },
    );
    const headers = {
      Authorization: `Bearer ${session.body.data.accessToken}`,
    };
    return { ...service, session: session.body.data, headers };
  };
  const item = (sequenceNo: number, recordedAt = now().toISOString()) => ({
    eventId: `sim-device-1:${sequenceNo}`,
    deviceId: "sim-device-1",
    driverId: DRIVER.driverId,
    vehicleId: null,
    taskId: null,
    sequenceNo,
    recordedAt,
    lat: 25.033,
    lng: 121.5,
    accuracyM: 5,
    workState: "available",
    appState: "background",
    transportMode: "background",
    networkType: "unknown",
  });

  it("lets nobody in without this run's activation, and logs no token", async () => {
    const { app: call, log, session, headers } = await signedIn();
    const wrong = { activationToken: "wrong", deviceId: "sim-device-1" };
    expect(
      (await call("POST", "/api/auth/driver/device/register", wrong)).status,
    ).toBe(401);
    expect((await call("GET", "/api/driver/tasks")).status).toBe(401);
    const forged = { Authorization: "Bearer forged" };
    expect(
      (await call("GET", "/api/driver/tasks", undefined, forged)).status,
    ).toBe(401);
    expect(
      (await call("GET", "/api/driver/tasks", undefined, headers)).status,
    ).toBe(200);

    const renewed = await call("POST", "/api/auth/driver/device/refresh", {
      refreshToken: session.refreshToken,
    });
    expect(renewed.status).toBe(200);
    expect(renewed.body.data).toMatchObject({ driverId: DRIVER.driverId });

    const text = JSON.stringify(log);
    for (const secret of [
      DRIVER.activationToken,
      session.accessToken,
      session.refreshToken,
      renewed.body.data.accessToken,
      "forged",
    ])
      expect(text).not.toContain(secret);
  });

  it.each(REFUSED_HOSTS)(
    "refuses and reports a request to %s",
    async (host) => {
      const { app: call, log, headers } = await signedIn();
      const reply = await call(
        "POST",
        "/api/driver/sos-events",
        { clientEventId: "x" },
        { ...headers, Host: host },
      );
      expect(reply.status).toBe(421);
      expect(log.at(-1)).toMatchObject({
        caller: "outside",
        method: "POST",
        host,
        path: "/api/driver/sos-events",
      });
      expect(log.some((entry) => entry.sos)).toBe(false);
    },
  );

  it("counts an eventId once and moves the driver only forward", async () => {
    const { app: call, headers } = await signedIn();
    const post = async (...items: object[]) =>
      (await call("POST", LOCATIONS, { items }, headers)).body.data.items;
    expect(await post(item(2, "2026-12-25T08:02:00.000Z"))).toMatchObject([
      { duplicate: false, currentLocationUpdated: true },
    ]);
    expect(
      await post(
        item(1, "2026-12-25T08:01:00.000Z"),
        item(2, "2026-12-25T08:02:00.000Z"),
        item(3, "2026-12-25T08:03:00.000Z"),
      ),
    ).toMatchObject([
      { accepted: true, duplicate: false, currentLocationUpdated: false },
      { accepted: true, duplicate: true, currentLocationUpdated: false },
      { accepted: true, duplicate: false, currentLocationUpdated: true },
    ]);
    const other = { ...item(4), driverId: "someone-else" };
    expect(
      (await call("POST", LOCATIONS, { items: [other] }, headers)).status,
    ).toBe(403);
  });

  it("takes a request whose answer is lost, and keeps losing for five seconds", async () => {
    const { app: call, control, log, headers } = await signedIn();
    const post = () => call("POST", LOCATIONS, { items: [item(1)] }, headers);
    await control("lose/positions");
    clock += 60_000; // The clock starts with the first answer, not here.
    await expect(post()).rejects.toThrow("socket hang up");
    clock += 4_900;
    await expect(post()).rejects.toThrow("socket hang up");
    clock += 100;
    expect((await post()).body.data.items).toMatchObject([{ duplicate: true }]);
    expect(
      log
        .filter((entry) => entry.path === LOCATIONS)
        .map(({ status, positions }) => [status, positions![0]!.duplicate]),
    ).toEqual([
      ["answer_lost", false],
      ["answer_lost", true],
      [200, true],
    ]);
  });

  it("answers what the App asks for at its start, with a trip only in its turn", async () => {
    const { app: call, control, headers } = await signedIn();
    for (const url of [
      "/api/admin/flags",
      "/api/admin/flags/driver-app.shift/enabled",
      "/api/identity/context",
      "/api/driver/tasks",
      "/api/driver/task-views",
      "/api/platform-presence",
      `/api/driver-settings/${DRIVER.driverId}`,
      "/api/driver/platform-notices",
      "/api/driver/platform-notices/notifications",
      "/api/notifications",
      "/api/shift-attendance/shifts",
    ])
      expect((await call("GET", url, undefined, headers)).status, url).toBe(
        200,
      );
    const trips = async (scenario: string) => {
      await control(`scenario/${scenario}`);
      const { body } = await call(
        "GET",
        "/api/driver/tasks",
        undefined,
        headers,
      );
      return body.data.items.map((task: { status: string }) => task.status);
    };
    expect(await trips("background_on_duty")).toEqual([]);
    expect(await trips("observe_on_duty_after_returning")).toEqual([]);
    expect(await trips("background_on_trip")).toEqual(["on_trip"]);
    expect(await trips("sos_offline")).toEqual(["on_trip"]);
  });

  it("does not let a fact rewrite when and where it was noted", async () => {
    const { control, log } = await signedIn();
    await control("fact", {
      fact: "network",
      state: "online",
      seq: 1,
      at: "2020-01-01T00:00:00.000Z",
      scenario: "sos_offline",
      caller: "app",
    });
    expect(log.at(-1)).toMatchObject({
      seq: log.length,
      at: now().toISOString(),
      scenario: "setup",
      caller: "script",
    });
  });

  it("tells the script what has arrived in this scenario, and what has not", async () => {
    const { app: call, control, headers } = await signedIn();
    const served = async (condition: string) =>
      (await control(`wait/${condition}?seconds=0`)).served;
    expect(await served("registered")).toBe(true);
    await control("scenario/on_duty");
    expect(await served("registered")).toBe(false);
    const { lat, lng } = await control("move");
    expect(await served("position_from_here")).toBe(false);
    expect(await served("position_on_duty")).toBe(false);
    const here = { ...item(1), lat, lng: lng + 0.0001 };
    await call("POST", LOCATIONS, { items: [here] }, headers);
    expect(await served("position_from_here")).toBe(true);
    expect(await served("position_on_duty")).toBe(true);
    expect(await served("position_on_trip")).toBe(false);
    expect(await served("queue_delivered")).toBe(false);
    const rows = [{ eventId: here.eventId }];
    await control("fact", { fact: "queue", label: "offline", rows });
    expect(await served("queue_delivered")).toBe(true);
    await control("fact", {
      fact: "queue",
      label: "offline",
      rows: [...rows, { eventId: "sim-device-1:2" }],
    });
    expect(await served("queue_delivered")).toBe(false);
    expect(await control("wait/no_such_condition")).toEqual({
      error: "unknown control action",
    });
  });
});

/* ------------------------------------------------------- the command line */

describe("local-service.mjs on the command line", () => {
  const cli = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["--no-warnings", `${CHECK}/local-service.mjs`, ...args],
      { cwd: ROOT, encoding: "utf8" },
    );
    return { status, stdout, stderr };
  };
  const file = (name: string, content: unknown) => {
    const target = path.join(work, name);
    writeFileSync(
      target,
      typeof content === "string" ? content : JSON.stringify(content),
    );
    return target;
  };
  const receipt = (log: Entry[], steps: string) => {
    const target = path.join(work, "receipt.json");
    rmSync(target, { force: true });
    const result = cli(
      "receipt",
      file("build.json", BUILD),
      file("steps.tsv", steps),
      file("log.json", log),
      target,
    );
    return {
      ...result,
      receipt: JSON.parse(readFileSync(target, "utf8")) as Receipt,
    };
  };
  const steps = NAMES.map((name) => `${name}\tpassed\n`).join("");

  it("ends with 0 only for a run that passed", () => {
    const passed = receipt(good, steps);
    expect(passed).toMatchObject({ status: 0, receipt: { passed: true } });
    expect(passed.stdout.match(/^PASS /gm)).toHaveLength(NAMES.length);

    const failed = receipt(
      good,
      steps.replace("on_trip\tpassed", "on_trip\tfailed"),
    );
    expect(failed).toMatchObject({ status: 1, receipt: { passed: false } });
    expect(failed.stdout).toContain(
      "FAIL background_on_trip (emulator failed, requests passed)",
    );
  });

  it("does not let a later success undo a failure", () => {
    const again = receipt(good, `sos_offline\tfailed\n${steps}`);
    expect(again).toMatchObject({ status: 1, receipt: { passed: false } });
  });

  it("reads the App's own database", async () => {
    const directory = mkdtempSync(path.join(work, "queue-"));
    const { queue, end } = startApp(
      directory,
      () => new Date(),
      async () => {
        throw new TypeError("Network request failed");
      },
    );
    for (const lng of [121.5, 121.503])
      await queue.enqueueDriverLocationEvent({
        taskId: null,
        recordedAt: new Date().toISOString(),
        lat: 25.033,
        lng,
        accuracyM: 5,
        workState: "available",
        appState: "background",
        transportMode: "background",
        networkType: "unknown",
      });
    await queue.flushDriverLocationQueue();
    const { status, stdout } = cli("queue", path.join(directory, QUEUE_FILE));
    end();
    expect(status).toBe(0);
    const rows = JSON.parse(stdout);
    expect(rows).toMatchObject([
      { lat: 25.033, lng: 121.5, retryCount: 1, status: "failed_retryable" },
      { lat: 25.033, lng: 121.503 },
    ]);
    expect(rows[0].eventId).toBe(`sim-device-1:${rows[0].sequenceNo}`);
    expect(rows[1].sequenceNo).toBe(rows[0].sequenceNo + 1);
  });

  it("names every API address the App knows", () => {
    const sources = [
      ...["app", "lib", "components"].flatMap((folder) =>
        readdirSync(path.join(ROOT, "apps/driver-app", folder), {
          recursive: true,
          encoding: "utf8",
        }).map((name) => `apps/driver-app/${folder}/${name}`),
      ),
      ...["app.config.ts", "app.json", "eas.json"].map(
        (name) => `apps/driver-app/${name}`,
      ),
      "packages/api-client/src/index.ts",
    ].filter((name) => /\.(ts|tsx|json)$/.test(name));
    const found = new Set(
      sources.flatMap((name) =>
        [...read(name).matchAll(/(?:https?|wss?):\/\/([\w.-]+)/g)].map(
          ([, host]) => host!,
        ),
      ),
    );
    // Opened by another app, or never a real address.
    for (const known of ["maps.apple.com", "www.google.com", "proof.invalid"])
      expect(found.delete(known), known).toBe(true);
    expect([...found].sort()).toEqual([...REFUSED_HOSTS].sort());
    expect(cli("hosts").stdout.trim().split("\n")).toEqual([
      API_HOST,
      ...REFUSED_HOSTS,
    ]);
  });

  it("gives the App a link it accepts", () => {
    const { routeDriverActivationLink, takeDriverActivationToken } = appModule<{
      routeDriverActivationLink(link: string): string;
      takeDriverActivationToken(): string | null;
    }>("apps/driver-app/lib/driver-activation-link.ts");
    const link = cli("activation-link").stdout.trim();
    expect(routeDriverActivationLink(link)).toBe("/driver-activate");
    expect(takeDriverActivationToken()).toBe(DRIVER.activationToken);
  });
});

/* --------------------------------------------------------- run-emulator.sh */

/** Seconds between two positions of an available driver, from the App itself. */
function availableInterval() {
  const source = read("apps/driver-app/lib/driver-location-heartbeat.ts");
  const [, ms] = /case "available":\s*return \{ intervalMs: ([\d_]+)/.exec(
    source,
  )!;
  return Number(ms!.replaceAll("_", "")) / 1000;
}

describe("run-emulator.sh", () => {
  const script = read(`${CHECK}/run-emulator.sh`);
  const flow = yaml.loadAll(read(`${CHECK}/lifecycle-flow.yaml`));

  /** Loads the script as the workflow does, with `adb` and friends replaced. */
  const run = (
    commands: string,
    programs: Record<string, string> = {},
    env: Record<string, string> = { DRIVER_ANDROID_ALLOW_LOCAL: "1" },
  ) => {
    const directory = mkdtempSync(path.join(work, "script-"));
    const bin = path.join(directory, "bin");
    mkdirSync(bin);
    // Nothing here may reach a real emulator, network or build.
    const all = {
      adb: "",
      sudo: "",
      pnpm: "",
      sleep: "",
      curl: "cat",
      ...programs,
    };
    for (const [name, body] of Object.entries(all)) {
      const program = `#!/usr/bin/env bash\necho "${name} \${*//$'\\n'/ }" >> "$CALLS"\n${body}\n`;
      writeFileSync(path.join(bin, name), program);
      chmodSync(path.join(bin, name), 0o755);
    }
    const calls = path.join(directory, "calls");
    writeFileSync(calls, "");
    const { status, stdout, stderr } = spawnSync(
      "bash",
      ["-c", `source ${CHECK}/run-emulator.sh\n${commands}`],
      {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: directory,
          CALLS: calls,
          DRIVER_ANDROID_WORK_DIR: directory,
          ...env,
        },
      },
    );
    return {
      status,
      text: stdout + stderr,
      calls: readFileSync(calls, "utf8").split("\n").filter(Boolean),
      directory,
    };
  };
  /** The facts the script noted, from what it handed to `curl`. */
  const noted = `[[ "$*" != */fact ]] || cat >> "$HOME/facts"`;
  const notes = (directory: string) =>
    readFileSync(path.join(directory, "facts"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  it("does nothing on a machine that did not ask for it", () => {
    const { status, text, calls } = run("start", {}, {});
    expect(status).toBe(2);
    expect(text).toContain("DRIVER_ANDROID_ALLOW_LOCAL=1");
    expect(calls).toEqual([]);
  });

  // The passenger script may ask which zygote64 init started, by its parent.
  const reaching = (address: string) => `
    case "$*" in
      *PPid:*) echo 1301 ;;
      *"ping -c 1 -w 1 ${REFUSED_HOSTS[1]} "*) echo "PING x (${address}) 56(84) bytes of data." ;;
      *ping*) echo "PING x (10.0.2.2) 56(84) bytes of data." ;;
    esac`;
  it("builds nothing while one API name leads outside", () => {
    const { status, text, calls } = run(
      'echo app-ca.pem > "$WORK/app-ca-name"\nanswers_over_https() { echo "asked $1"; }\nbuild_app\necho built',
      { adb: reaching("34.143.77.2") },
    );
    expect(status).not.toBe(0);
    expect(text).toContain(
      `${REFUSED_HOSTS[1]} resolves to 34.143.77.2 instead of this runner`,
    );
    expect(text).not.toContain("asked");
    expect(text).not.toContain("built");
    expect(calls.filter((call) => !call.startsWith("adb "))).toEqual([]);
  });
  it("asks every API name for an answer of this run", () => {
    const { status, text } = run(
      'echo app-ca.pem > "$WORK/app-ca-name"\nanswers_over_https() { echo "asked $1"; }\ncheck_host_names',
      { adb: reaching("10.0.2.2") },
    );
    expect(status).toBe(0);
    expect(text.match(/asked .*/g)).toEqual(
      [API_HOST, ...REFUSED_HOSTS].map((name) => `asked ${name}`),
    );
  });

  it("receives what the emulator sends to port 443, and undoes that", () => {
    const { status, calls, directory } = run(
      `start_service
      wait
      start_service
      wait
      stop
      stop`,
      {
        node: 'echo "${DRIVER_ANDROID_TLS_PORT:-443} $DRIVER_ANDROID_CONTROL_PORT" >> "$HOME/ports"',
      },
    );
    expect(status).toBe(0);
    const starts = readFileSync(path.join(directory, "ports"), "utf8")
      .trim()
      .split("\n");
    expect(starts).toHaveLength(2);
    expect(new Set(starts).size).toBe(1);
    const [port, control] = starts[0]!.split(" ");
    expect(control).not.toBe(port);
    const rule = (change: string) =>
      `sudo iptables -w -t nat ${change} OUTPUT -o lo -d 127.0.0.1 -p tcp --dport 443 -j REDIRECT --to-ports ${port}`;
    expect(calls.filter((call) => call.startsWith("sudo "))).toEqual([
      rule("-I"),
      rule("-D"),
    ]);
  });

  it("has steps for every scenario, and a screen for every mark", () => {
    const functions = [...script.matchAll(/^scenario_(\w+)\(\)/gm)].map(
      ([, name]) => name!,
    );
    expect(functions.filter((name) => name in SCENARIOS)).toEqual(NAMES);
    const text = JSON.stringify(flow);
    const steps = (from: string, pattern: RegExp) =>
      [...new Set([...from.matchAll(pattern)].map(([, name]) => name!))].sort();
    expect(steps(text, /STEP == '(\w+)'/g)).toEqual(
      steps(script, /^ {2}step (\w+)\b/gm),
    );
    expect(steps(text, /\/mark\/(\w+)/g)).toEqual(
      steps(read(`${CHECK}/local-service.mjs`), /isMark\("(\w+)"\)/g),
    );
    // It would grant the permission the first scenario is about.
    expect(text).not.toContain("launchApp");
  });

  // While it looks for the phone's place, the App draws a turning button that has
  // this name but no label and takes no tap: in run 51762955279 nobody went on
  // duty, and "nothing happened without the permission" said nothing.
  it("taps the button to go on duty only once its label is back", () => {
    const ready = { text: "上線打卡", enabled: true };
    for (const step of ["gate", "clock_in"]) {
      const { commands } = flow
        .flat()
        .find((command) =>
          JSON.stringify(command).includes(`STEP == '${step}'`),
        ).runFlow;
      const taps = commands.flatMap((command: unknown, index: number) =>
        /"tapOn".*上線打卡/.test(JSON.stringify(command)) ? [index] : [],
      );
      expect(taps).toHaveLength(1);
      expect(commands[taps[0]]).toEqual({ tapOn: ready });
      expect(commands[taps[0] - 1]).toEqual({
        extendedWaitUntil: { visible: ready, timeout: 120000 },
      });
    }
  });

  it("goes on after a failed scenario, and restores the network", () => {
    const { status, text, directory, calls } = run(
      `mkdir -p "$OUT/screens"
      scenario_one() { echo one; false; echo "went on"; }
      scenario_two() { echo two; }
      is_online() { true; }
      run_scenario one
      run_scenario two
      echo end`,
      {
        adb: '[[ "$*" != *airplane_mode_on* ]] || echo "$([[ -e "$HOME/was-on" ]] && echo 0 || echo 1)"; [[ "$*" != *"airplane-mode disable"* ]] || touch "$HOME/was-on"',
        curl: noted,
      },
    );
    expect(text).not.toContain("went on");
    expect(text).toContain("end\n");
    expect(status).toBe(0);
    expect(
      readFileSync(path.join(directory, "evidence/steps.tsv"), "utf8"),
    ).toBe("one\tfailed\ntwo\tpassed\n");
    expect(calls.filter((call) => call.includes("airplane-mode"))).toHaveLength(
      1,
    );
  });

  // `adb logcat` opens its file in the background, and a scenario can end before
  // that. Here the file goes missing every time.
  it("goes on when a scenario left no log of Android", () => {
    const { status, text, directory } = run(
      `mkdir -p "$OUT/screens"
      scenario_one() {
        for _ in {1..100}; do
          [[ ! -e "$OUT/logcat-one.log" ]] || break
          /bin/sleep 0.1
        done
        rm "$OUT/logcat-one.log"
      }
      scenario_two() { echo two; }
      run_scenario one
      run_scenario two
      echo end`,
      {
        adb: '[[ "$*" != *airplane_mode_on* ]] || echo 0',
        curl: noted,
      },
    );
    expect(text).toContain("::warning::one: Android's log is missing\n");
    expect(text).toContain("\nend\n");
    expect(status).toBe(0);
    expect(
      readFileSync(path.join(directory, "evidence/steps.tsv"), "utf8"),
    ).toBe("one\tpassed\ntwo\tpassed\n");
  });

  it("keeps Android's log from before Maestro empties it", () => {
    const { status, text, directory } = run(
      `mkdir -p "$OUT/screens"
      scenario_one() {
        for _ in {1..100}; do
          [[ ! -s "$OUT/logcat-one.log" ]] || break
          /bin/sleep 0.1
        done
        touch "$HOME/emptied"
      }
      run_scenario one
      gunzip -c "$OUT/logcat-one.log.gz"
      echo end`,
      {
        adb: `case "$*" in
          *airplane_mode_on*) echo 0 ;;
          "logcat -b all") echo "a line of the first minute"; exec /bin/sleep 50 ;;
          *"logcat"*" -d") [[ -e "$HOME/emptied" ]] || echo "a line of the first minute" ;;
        esac`,
        curl: noted,
      },
    );
    expect(text).toMatch(/a line of the first minute\nend\n$/);
    expect(status).toBe(0);
    expect(readdirSync(path.join(directory, "evidence"))).toContain(
      "logcat-one.log.gz",
    );
  });

  it("notes the end of the network after it, and its return before it", () => {
    const { status, directory, calls } = run(
      "answers_over_https() { true; }\ngo_offline\ngo_online",
      {
        adb: `case "$*" in
          *"airplane-mode enable") touch "$HOME/off" ;;
          *"airplane-mode disable") rm "$HOME/off" ;;
          *"dumpsys connectivity") [[ -e "$HOME/off" ]] && echo "Active default network: none" || echo "Active default network: 101" ;;
        esac`,
        curl: noted,
      },
    );
    expect(status).toBe(0);
    expect(notes(directory)).toEqual([
      { fact: "network", state: "offline" },
      { fact: "network", state: "online" },
    ]);
    expect(
      calls.map((call) =>
        call
          .replace(/^adb shell (cmd|dumpsys) connectivity ?/, "")
          .replace(/^curl .*/, "noted"),
      ),
    ).toEqual([
      "airplane-mode enable",
      "",
      "noted",
      "noted",
      "airplane-mode disable",
      "",
    ]);
  });
  it("gives each place to the App, and stays long enough between two", () => {
    const { status, calls, directory } = run(
      `set -e
      mkdir -p "$OUT/screens" "$WORK/maestro/bin"
      cp "$(command -v maestro)" "$WORK/maestro/bin/maestro"
      ANDROID_SERIAL=emulator-1 SCENARIO=x
      date() { cat "$HOME/clock"; }
      echo 1000 > "$HOME/clock"
      move
      echo 1005 > "$HOME/clock"
      move
      echo 1040 > "$HOME/clock"
      move`,
      {
        maestro: "",
        curl: `n="$(cat "$HOME/places" 2>/dev/null || echo 3)"; echo $((n + 1)) > "$HOME/places"
          echo "{\\"index\\":$n,\\"lat\\":25.033,\\"lng\\":121.50$n}"`,
      },
    );
    expect(status).toBe(0);
    const runs = calls.filter((call) => call.startsWith("maestro "));
    expect(
      runs.map((call) => [...call.matchAll(/-e (\S+)/g)].map(([, e]) => e)),
    ).toEqual(
      [3, 4, 5].map((n) => [
        "STEP=place",
        `SHOT=x_place_${n}`,
        "CONTROL=http://127.0.0.1:3913",
        "LAT=25.033",
        `LNG=121.50${n}`,
      ]),
    );
    expect(runs[0]).toContain(`${directory}/evidence/maestro/x_place_3 `);
    // Nothing before the first place; 27 of 32 seconds are left before the next
    // one; the third comes later than that by itself.
    expect(calls.filter((call) => call.startsWith("sleep "))).toEqual([
      "sleep 27",
    ]);
    // The App asks for a position every 30 seconds while the driver is available.
    expect(Number(/^STANDSTILL=(\d+)$/m.exec(script)![1])).toBeGreaterThan(
      availableInterval(),
    );
  });

  it("sets the place the script names, and waits less than Maestro's client does", () => {
    const place = flow
      .flat()
      .find((command) =>
        JSON.stringify(command).includes("STEP == 'place'"),
      ).runFlow;
    expect(place.commands).toEqual([
      { setLocation: { latitude: "${LAT}", longitude: "${LNG}" } },
      {
        evalScript:
          "${http.get(CONTROL + '/wait/position_from_here?seconds=8')}",
      },
    ]);
    expect(script).not.toMatch(/^[^#]*\bgeo fix\b/m);
  });

  it("notes what the phone still holds when nothing arrives from a place", () => {
    const deliver = (served: boolean, readQueue: string) =>
      run(
        `set -e
        move() { :; }
        read_queue() { ${readQueue}; }
        SCENARIO=x
        move_and_deliver
        echo went on`,
        {
          curl: `${noted}\n[[ "$*" != */wait/* ]] || echo '{"served":${served}}'`,
        },
      );
    const missed = deliver(false, `echo '[{"eventId":"a:1"}]'`);
    expect(missed.text).toContain("x: nothing from this place in 60 seconds");
    expect(missed.text).toContain("went on");
    expect(notes(missed.directory)).toEqual([
      { fact: "queue", label: "not_delivered", rows: [{ eventId: "a:1" }] },
    ]);
    // Without the database, the next places still count.
    expect(deliver(false, "return 1").text).toContain("went on");
    const arrived = deliver(true, "echo '[]'");
    expect(arrived.text).toContain("went on");
    expect(arrived.calls.join("\n")).not.toContain("/fact");
  });
  it("rejects missing or corrupt SQLite queue files instead of returning an empty queue", async () => {
    await expect(readQueue(path.join(work, "missing.db"))).rejects.toThrow();

    const corruptFile = path.join(work, "corrupt.db");
    writeFileSync(corruptFile, "not a sqlite database");
    await expect(readQueue(corruptFile)).rejects.toThrow();
  });

  it("fails is_queued_from_here and note_queue on read error or missing position", () => {
    const readFail = run("LAT=25.033\nLNG=121.560\nis_queued_from_here", {
      adb: "exit 1",
    });
    expect(readFail.status).not.toBe(0);

    const noteFail = run("note_queue before_stop", {
      adb: "exit 1",
      curl: noted,
    });
    expect(noteFail.status).not.toBe(0);
    expect(noteFail.calls.join("\n")).not.toContain("/fact");

    const invalidCases: [string, string, string][] = [
      ["missing lat", "LAT=25.033\nLNG=121.560", '[{"eventId":"a:1","lat":null,"lng":121.560}]'],
      ["missing lng", "LAT=25.033\nLNG=121.560", '[{"eventId":"a:1","lat":25.033,"lng":null}]'],
      ["wrong lat", "LAT=25.033\nLNG=121.560", '[{"eventId":"a:1","lat":25.100,"lng":121.560}]'],
      ["wrong lng", "LAT=25.033\nLNG=121.560", '[{"eventId":"a:1","lat":25.033,"lng":121.500}]'],
      ["string lat", "LAT=25.033\nLNG=121.560", '[{"eventId":"a:1","lat":"25.033","lng":121.560}]'],
      ["missing eventId", "LAT=25.033\nLNG=121.560", '[{"lat":25.033,"lng":121.560}]'],
      ["unset LAT", "LAT=\nLNG=121.560", '[{"eventId":"a:1","lat":25.033,"lng":121.560}]'],
    ];
    for (const [label, vars, payload] of invalidCases) {
      const result = run(
        `read_queue() { echo '${payload}'; }
        ${vars}
        is_queued_from_here`,
      );
      expect(result.status, label).not.toBe(0);
    }

    const presentBoth = run(
      `read_queue() { echo '[{"eventId":"a:1","lat":25.0331,"lng":121.5601}]'; }
      LAT=25.033
      LNG=121.560
      is_queued_from_here`,
    );
    expect(presentBoth.status).toBe(0);
  });

  it("does not call it offline while Android still has a network", () => {
    const { status, text } = run("wait_for x 2 is_offline; echo went on", {
      adb: 'echo "Active default network: 101"',
    });
    expect(text).toContain("x did not become ready");
    expect(text).not.toContain("went on");
    expect(status).not.toBe(0);
    expect(run("is_offline").status).not.toBe(0);
  });

  it("believes an ended process only from Android's own report", () => {
    const ended = (line: string) =>
      run("is_reported_ended 4321", { adb: `echo '${line}'` }).status;
    const report = (user: number, process: number, app: string) =>
      `12-25 08:00:00.000  600  700 I am_proc_died: [${user},${process},${app},200,4]`;
    expect(ended(report(0, 4321, "com.cctechsupport.drts.driver"))).toBe(0);
    expect(ended(report(0, 432, "com.cctechsupport.drts.driver"))).not.toBe(0);
    expect(ended(report(0, 4321, "com.android.chrome"))).not.toBe(0);
    expect(ended("")).not.toBe(0);
  });
  it("ends the process with a signal and notes the one that ended", () => {
    const { status, directory, calls } = run("end_as_system 4321", {
      adb: `case "$*" in
        *"logcat -b events -d") echo "I am_proc_died: [0,4321,com.cctechsupport.drts.driver,200,4]" ;;
        *pidof*) echo 5000 ;;
      esac`,
      curl: noted,
    });
    expect(status).toBe(0);
    expect(calls).toContain("adb shell kill -9 4321");
    expect(notes(directory)).toEqual([
      {
        fact: "app",
        state: "ended_by_system",
        processId: "4321",
        reported: true,
        restartedByAndroid: true,
      },
    ]);
  });
  it("tells a forced stop from an App that only has no process", () => {
    const stopped = (flags: string, process = "") =>
      run("is_force_stopped", {
        adb: `case "$*" in
          *pidof*) echo "${process}" ;;
          *"dumpsys package"*) echo "    User 0: installed=true ${flags} enabled=0" ;;
        esac`,
      }).status;
    expect(stopped("stopped=true notLaunched=false")).toBe(0);
    expect(stopped("stopped=false notLaunched=false")).not.toBe(0);
    expect(stopped("stopped=true notLaunched=false", "4321")).not.toBe(0);
  });

  it("reads which app is on the screen", () => {
    const front = (app: string) =>
      `echo "  topResumedActivity=ActivityRecord{1a2b3c u0 ${app}/.MainActivity t12}"`;
    const both = (adb: string) =>
      ["app_in_front", "app_in_background"].map(
        (question) => run(question, { adb }).status === 0,
      );
    expect(both(front("com.cctechsupport.drts.driver"))).toEqual([true, false]);
    expect(both(front("com.google.android.apps.nexuslauncher"))).toEqual([
      false,
      true,
    ]);
    // Android not answering is neither.
    expect(both("exit 1")).toEqual([false, false]);
  });

  it("notes what Android says about the location permission", () => {
    const permission = (background: boolean) => {
      const { directory } = run("note_permission", {
        adb: `cat <<'TEXT'
      runtime permissions:
        android.permission.ACCESS_FINE_LOCATION: granted=true, flags=[ USER_SENSITIVE_WHEN_GRANTED]
        android.permission.ACCESS_BACKGROUND_LOCATION: granted=${background}, flags=[ RESTRICTION_INSTALLER_EXEMPT]
TEXT`,
        curl: noted,
      });
      return notes(directory);
    };
    expect(permission(false)).toEqual([
      { fact: "permission", foreground: true, background: false },
    ]);
    expect(permission(true)).toEqual([
      { fact: "permission", foreground: true, background: true },
    ]);
  });
});

describe("the workflow", () => {
  const text = read(WORKFLOW);
  const workflow = yaml.load(text);
  const steps: { name?: string; uses?: string; run?: string }[] =
    workflow.jobs.emulator.steps;
  const commands = steps.map((step) => step.run ?? "").join("\n");

  it("costs nothing and needs no secret", () => {
    expect(workflow.jobs.emulator.if).toBe(
      "${{ !github.event.repository.private }}",
    );
    expect(workflow.jobs.emulator["runs-on"]).toBe("ubuntu-24.04");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(text).not.toMatch(/\bsecrets\.|\bvars\./);
  });

  it("tests the candidate with the Android project of this repository", () => {
    expect(steps[0]).toMatchObject({
      with: { ref: "${{ github.event.pull_request.head.sha }}" },
    });
    const script = read(`${CHECK}/run-emulator.sh`).replace(/^\s*#.*$/gm, "");
    for (const source of [commands, script])
      expect(source).not.toMatch(/\bprebuild\b|\beas\b|--clear|keystore/i);
    expect(script).toContain("./gradlew :app:assembleRelease");
  });

  it("uses only pinned actions, and always cleans up and keeps the evidence", () => {
    for (const { uses } of steps)
      if (uses) expect(uses).toMatch(/^[\w./-]+@[0-9a-f]{40}$/);
    expect(commands.match(/\$RUN [\w-]+/g)).toEqual([
      "$RUN start",
      "$RUN build-app",
      "$RUN test",
      "$RUN stop",
    ]);
    const always = steps.filter((step) => "if" in step);
    expect(always).toMatchObject([
      { run: "$RUN stop", if: "${{ always() }}" },
      {
        uses: expect.stringContaining("upload-artifact"),
        if: "${{ always() }}",
      },
    ]);
  });

  it("runs when anything it loads changes", () => {
    const { paths } = workflow.on.pull_request;
    expect(paths).toEqual(
      expect.arrayContaining([
        WORKFLOW,
        `${CHECK}/**`,
        "tests/e2e/pax-native-android-return/run-emulator.sh",
        "apps/driver-app/**",
        "packages/api-client/src/**",
        "packages/contracts/src/**",
      ]),
    );
  });
});
