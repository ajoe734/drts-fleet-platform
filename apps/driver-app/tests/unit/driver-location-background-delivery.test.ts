import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DriverLocationHeartbeatBatchRequest,
  DriverLocationHeartbeatEnvelope,
} from "@drts/contracts";

// A phone whose App is in the background. React Native stops JavaScript timers
// there (JavaTimerManager.onHostPause), while native events still arrive:
// positions, SQLite results and network answers. So the timers below are fake
// and never advanced, and only the clock moves.
//
// Real: the location module, the queue and its SQL, the driver client with its
// session refresh, ApiClient, React Native's own fetch and AbortController, and
// the JavaScript of expo/fetch. Simulated: the native half and the server.
// This is not a check on an emulator or a real phone.

const nodeRequire = createRequire(import.meta.url);
const reactNativeRequire = createRequire(
  nodeRequire.resolve("react-native/package.json"),
);
const expoFetchDir = path.join(
  path.dirname(nodeRequire.resolve("expo/package.json")),
  "src/winter/fetch",
);
const whatwg = reactNativeRequire("whatwg-fetch") as {
  fetch: typeof fetch;
  Headers: typeof Headers;
  Response: typeof Response;
};
const abortController = reactNativeRequire("abort-controller") as {
  AbortController: typeof AbortController;
  AbortSignal: typeof AbortSignal;
};

const START = Date.parse("2026-12-25T10:00:00.000Z");
const API = "https://api.driver.test";
const LOCATION_PATH = "/api/driver/location-heartbeats/batch";
const REFRESH_PATH = "/api/auth/driver/device/refresh";

type Location = {
  coords: { latitude: number; longitude: number; accuracy: number };
  timestamp: number;
};

const phone = vi.hoisted(() => ({
  documentsDir: "",
  secureStore: new Map<string, string>(),
  lastKnown: null as Location | null,
  onWatch: undefined as ((position: Location) => void) | undefined,
  onSetItem: undefined as
    | ((
        key: string,
        value: string,
        commit: () => void,
      ) => Promise<void> | void)
    | undefined,
  onLocations: undefined as
    | ((body: { data: { locations: unknown[] } }) => Promise<void>)
    | undefined,
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { apiBaseUrl: "https://api.driver.test" } } },
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => phone.secureStore.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    const commit = () => {
      phone.secureStore.set(key, value);
    };
    if (phone.onSetItem) {
      await phone.onSetItem(key, value, commit);
      return;
    }
    commit();
  },
  deleteItemAsync: async (key: string) => {
    phone.secureStore.delete(key);
  },
}));

vi.mock("expo-task-manager", () => ({
  isTaskDefined: () => false,
  defineTask: (_name: string, handler: typeof phone.onLocations) => {
    phone.onLocations = handler;
  },
}));

vi.mock("expo-location", () => {
  const granted = async () => ({ granted: true });
  return {
    Accuracy: { Balanced: 3 },
    ActivityType: { AutomotiveNavigation: 2 },
    getForegroundPermissionsAsync: granted,
    requestForegroundPermissionsAsync: granted,
    getBackgroundPermissionsAsync: granted,
    requestBackgroundPermissionsAsync: granted,
    hasStartedLocationUpdatesAsync: async () => false,
    startLocationUpdatesAsync: async () => undefined,
    stopLocationUpdatesAsync: async () => undefined,
    getLastKnownPositionAsync: async () => phone.lastKnown,
    getCurrentPositionAsync: async () => null,
    watchPositionAsync: async (_options: unknown, callback: typeof phone.onWatch) => {
      phone.onWatch = callback;
      return {
        remove: () => {
          if (phone.onWatch === callback) phone.onWatch = undefined;
        },
      };
    },
  };
});

vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: async (name: string) => {
    const database = new DatabaseSync(path.join(phone.documentsDir, name));
    return {
      closeAsync: async () => database.close(),
      execAsync: async (sql: string) => database.exec(sql),
      runAsync: async (sql: string, args: SQLInputValue[] = []) =>
        database.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, args: SQLInputValue[] = []) =>
        database.prepare(sql).get(...args) ?? null,
      getAllAsync: async (sql: string, args: SQLInputValue[] = []) =>
        database.prepare(sql).all(...args),
    };
  },
}));

/** Metro gives phones driver-fetch.native.ts and the web App driver-fetch.ts. */
let platform: "native" | "web";

/**
 * What the network does with one request.
 * - silent: nothing ever comes back
 * - silent-body: the status arrives, the rest never does
 * - cut: the connection breaks before an answer
 * - cut-body: the connection breaks halfway through the answer
 */
type Network = "ok" | "silent" | "silent-body" | "cut" | "cut-body";

/**
 * Follows recordDriverLocationEvent in apps/api: a repeated event id is accepted
 * but stored once. Access and refresh tokens are valid for one generation.
 */
class DriverServer {
  readonly network: Network[] = [];
  readonly locationRequests: string[][] = [];
  readonly stored: DriverLocationHeartbeatEnvelope[] = [];
  readonly paths: string[] = [];
  readonly bodies: string[] = [];
  answerAsync?: (
    url: string,
    authorization: string | undefined,
    body: string,
  ) =>
    | Promise<{ status: number; body: string }>
    | { status: number; body: string };
  refreshes = 0;
  readonly consumedRefreshTokens = new Set<string>();
  tokenGeneration = 1;
  open = 0;
  mostOpenLocationRequests = 0;

  answer(
    url: string,
    authorization: string | undefined,
    body: string,
  ): { status: number; body: string } {
    const requestPath = url.slice(API.length);
    this.paths.push(requestPath);
    this.bodies.push(body);
    if (requestPath === REFRESH_PATH) {
      const { refreshToken } = JSON.parse(body) as { refreshToken: string };
      if (
        this.consumedRefreshTokens.has(refreshToken) ||
        refreshToken !== `refresh-${this.tokenGeneration - 1}`
      ) {
        return this.error(401, "DRIVER_DEVICE_REUSE_DETECTED");
      }
      this.consumedRefreshTokens.add(refreshToken);
      this.refreshes += 1;
      return this.data(session(this.tokenGeneration));
    }
    if (authorization !== `Bearer access-${this.tokenGeneration}`) {
      return this.error(401, "JWT_INVALID");
    }
    if (requestPath !== LOCATION_PATH) {
      return this.data({ items: [] });
    }
    const { items } = JSON.parse(body) as DriverLocationHeartbeatBatchRequest;
    this.locationRequests.push(items.map(placeOf));
    return this.data({
      items: items.map((item) => {
        const duplicate = this.stored.some(
          (event) => event.eventId === item.eventId,
        );
        if (!duplicate) this.stored.push(item);
        return {
          eventId: item.eventId,
          accepted: true,
          duplicate,
          currentLocationUpdated: !duplicate,
          serverReceivedAt: new Date().toISOString(),
        };
      }),
    });
  }

  private data(data: unknown) {
    return { status: 200, body: JSON.stringify({ data }) };
  }

  private error(status: number, code: string) {
    return {
      status,
      body: JSON.stringify({
        error: { code, message: code, retryable: false, traceId: "trace" },
      }),
    };
  }
}

let server: DriverServer;

const nativeTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Lets every native event and promise that can still finish do so. */
async function settle() {
  for (let turn = 0; turn < 60; turn += 1) await nativeTurn();
}

function session(generation: number) {
  return {
    driverId: "driver-001",
    deviceId: "device-001",
    bindingId: "binding-001",
    accessToken: `access-${generation}`,
    refreshToken: `refresh-${generation}`,
  };
}

/** The native network module below both kinds of fetch. */
function exchange(
  url: string,
  headers: Record<string, string>,
  body: string,
  on: {
    head: (status: number) => void;
    end: (body: string) => void;
    cut: (partialBody: string) => void;
  },
): () => void {
  const network = server.network.shift() ?? "ok";
  const isLocation = url === `${API}${LOCATION_PATH}`;
  let open = true;
  const close = () => {
    if (open && isLocation) server.open -= 1;
    open = false;
  };
  if (isLocation) {
    server.open += 1;
    server.mostOpenLocationRequests = Math.max(
      server.mostOpenLocationRequests,
      server.open,
    );
  }
  void (async () => {
    await nativeTurn();
    if (network === "cut") {
      close();
      return on.cut("");
    }
    const authorization = Object.entries(headers).find(
      ([name]) => name.toLowerCase() === "authorization",
    )?.[1];
    const answer = server.answerAsync
      ? await server.answerAsync(url, authorization, body)
      : server.answer(url, authorization, body);
    if (!open) return;
    if (network === "silent") return;
    on.head(answer.status);
    if (network === "silent-body") return;
    await nativeTurn();
    if (!open) return;
    close();
    if (network === "cut-body") on.cut(answer.body.slice(0, 12));
    else on.end(answer.body);
  })();
  return close;
}

/** XMLHttpRequest of React Native, below its built-in fetch. */
class NativeXMLHttpRequest {
  status = 0;
  statusText = "";
  responseURL = "";
  response = "";
  readyState = 0;
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  onreadystatechange?: () => void;
  private url = "";
  private readonly headers: Record<string, string> = {};
  private close = () => {};

  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  getAllResponseHeaders() {
    return "content-type: application/json\r\n";
  }
  abort() {
    this.close();
    this.onabort?.();
  }
  send(body: string) {
    this.close = exchange(this.url, this.headers, body, {
      head: (status) => {
        this.status = status;
      },
      end: (response) => {
        this.response = response;
        this.onload?.();
      },
      cut: () => this.onerror?.(),
    });
  }
}

/** ExpoFetchModule.kt with NativeRequest.kt and NativeResponse.kt. */
class NativeResponse {
  state = "INITIALIZED";
  status = -1;
  statusText = "";
  _rawHeaders: [string, string][] = [];
  received = "";
  error = "";
  private listeners: Array<() => boolean> = [];

  addListener() {}
  removeListener() {}
  removeAllListeners() {}

  become(state: string) {
    this.state = state;
    this.listeners = this.listeners.filter((listener) => !listener());
  }
  waitFor(states: string[]): Promise<void> {
    if (states.includes(this.state)) return Promise.resolve();
    return new Promise((resolve) => {
      this.listeners.push(() => {
        if (!states.includes(this.state)) return false;
        resolve();
        return true;
      });
    });
  }
  // As on Android, a broken body still ends as completed, with what came in.
  async text() {
    await this.waitFor(["BODY_COMPLETED"]);
    return this.received;
  }
}

class NativeRequest {
  private close = () => {};
  constructor(private readonly response: NativeResponse) {}

  async start(
    url: string,
    init: { headers: [string, string][]; method: string },
    requestBody: Uint8Array | null,
  ) {
    const response = this.response;
    const needsBody = ["POST", "PUT", "PATCH"].includes(init.method);
    if (requestBody && !needsBody) {
      throw new Error(`method ${init.method} must not have a request body.`);
    }
    // byteArrayOf(0) in NativeRequest.kt is one zero byte, not an empty body.
    const body = requestBody ?? Uint8Array.from(needsBody ? [0] : []);
    response.become("STARTED");
    this.close = exchange(
      url,
      Object.fromEntries(init.headers),
      new TextDecoder().decode(body),
      {
        head: (status) => {
          response.status = status;
          response._rawHeaders = [["Content-Type", "application/json"]];
          response.become("RESPONSE_RECEIVED");
        },
        end: (text) => {
          response.received = text;
          response.become("BODY_COMPLETED");
        },
        cut: (partial) => {
          const answered = response.state === "RESPONSE_RECEIVED";
          response.received = partial;
          response.error = "unexpected end of stream";
          response.become("ERROR_RECEIVED");
          if (answered) response.become("BODY_COMPLETED");
        },
      },
    );
    await response.waitFor(["RESPONSE_RECEIVED", "ERROR_RECEIVED"]);
    if (response.state === "ERROR_RECEIVED") throw new Error(response.error);
  }
  cancel() {
    this.close();
    this.response.error = "Fetch request has been canceled";
    this.response.become("ERROR_RECEIVED");
  }
}

const placeOf = (event: { lng: number }) =>
  `place ${Math.round((event.lng - 121.5) / 0.003)}`;

function rowsOnPhone(): string[] {
  const database = new DatabaseSync(
    path.join(phone.documentsDir, "drts-driver-location-queue.db"),
  );
  try {
    return database
      .prepare(
        "SELECT status, payload_json FROM pending_location_events ORDER BY sequence_no",
      )
      .all()
      .map(
        (row) =>
          `${placeOf(JSON.parse(String(row.payload_json)) as { lng: number })} ${String(row.status)}`,
      );
  } finally {
    database.close();
  }
}

function sampleAt(place: number, timestamp: number): Location {
  return {
    coords: {
      latitude: 25.033,
      longitude: 121.5 + place * 0.003,
      accuracy: 8,
    },
    timestamp,
  };
}

/** The driver reaches a place; without `seconds` 40 s after the last one. */
async function arriveAt(place: number, seconds = 40) {
  vi.setSystemTime(Date.now() + seconds * 1000);
  const location = sampleAt(place, Date.now());
  await phone.onLocations?.({ data: { locations: [location] } });
  await settle();
}

async function startTrip() {
  const driver = await import("@/lib/api-client");
  const heartbeat = await import("../../lib/driver-location-heartbeat");
  await driver.initializeDriverIdentity();
  const result = await heartbeat.syncDriverLocationHeartbeat({
    taskId: "task-001",
    driverId: "driver-001",
    status: "on_trip",
  });
  expect(result.status).toBe("active");
  await settle();
  return { driver, heartbeat };
}

/** The screen's own check, taken from its source: trip.tsx does not export it. */
async function loadTripErrorCheck(): Promise<(error: unknown) => boolean> {
  const file = path.resolve(import.meta.dirname, "../../app/trip.tsx");
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const check = source.statements.find(
    (statement) =>
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === "isTemporaryTripRefreshError",
  );
  if (!check) throw new Error("isTemporaryTripRefreshError is not in trip.tsx");
  const { outputText } = ts.transpileModule(check.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  const { ApiClientError } = await import("@drts/api-client");
  return new Function(
    "ApiClientError",
    `${outputText}; return isTemporaryTripRefreshError;`,
  )(ApiClientError) as (error: unknown) => boolean;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({
    now: START,
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  vi.stubGlobal("fetch", whatwg.fetch);
  vi.stubGlobal("Headers", whatwg.Headers);
  vi.stubGlobal("Response", whatwg.Response);
  vi.stubGlobal("AbortController", abortController.AbortController);
  vi.stubGlobal("AbortSignal", abortController.AbortSignal);
  vi.stubGlobal("XMLHttpRequest", NativeXMLHttpRequest);
  // Set again for each test: vi.resetModules() keeps the result of a mock, and
  // with it the open requests of the test before.
  platform = "native";
  vi.doMock("@/lib/driver-fetch", () =>
    platform === "native"
      ? vi.importActual("../../lib/driver-fetch.native")
      : vi.importActual("../../lib/driver-fetch"),
  );
  vi.doMock("expo/fetch", () => import(path.join(expoFetchDir, "fetch.ts")));
  vi.doMock(path.join(expoFetchDir, "ExpoFetchModule.ts"), () => ({
    ExpoFetchModule: { NativeRequest, NativeResponse },
  }));
  vi.spyOn(console, "info").mockImplementation(() => undefined);

  server = new DriverServer();
  phone.documentsDir = mkdtempSync(path.join(tmpdir(), "drv-background-"));
  phone.lastKnown = null;
  phone.onWatch = undefined;
  phone.onLocations = undefined;
  phone.onSetItem = undefined;
  phone.secureStore.clear();
  phone.secureStore.set("drts.driver.deviceId", "device-001");
  phone.secureStore.set("drts.driver.session", JSON.stringify(session(1)));
});

afterEach(async () => {
  const queue = await import("../../lib/driver-location-offline-queue");
  await queue.__resetDriverLocationOfflineQueueForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(phone.documentsDir, { recursive: true, force: true });
});

describe("driver App in the background", () => {
  it("stores every position while the first send is still unanswered", async () => {
    await startTrip();
    server.network.push("silent");

    await arriveAt(1);
    await arriveAt(2, 5);
    await arriveAt(3, 5);
    await arriveAt(4, 5);

    expect(rowsOnPhone()).toEqual([
      "place 1 sending",
      "place 2 pending",
      "place 3 pending",
      "place 4 pending",
    ]);
  });

  it("delivers each position in order and empties the queue", async () => {
    await startTrip();

    for (const place of [1, 2, 3, 4]) await arriveAt(place);

    expect(server.locationRequests).toEqual([
      ["place 1"],
      ["place 2"],
      ["place 3"],
      ["place 4"],
    ]);
    expect(rowsOnPhone()).toEqual([]);
  });

  it("sends one batch at a time and keeps the sequence order in the next one", async () => {
    await startTrip();
    server.network.push("silent");

    await arriveAt(1);
    await arriveAt(2, 5);
    await arriveAt(3, 5);
    expect(server.locationRequests).toEqual([["place 1"]]);
    // 40 s after the first send the request is given up.
    await arriveAt(4, 30);

    expect(server.locationRequests).toEqual([
      ["place 1"],
      ["place 2", "place 3", "place 4"],
    ]);
    expect(server.mostOpenLocationRequests).toBe(1);
    const sequences = server.stored.map((event) => event.sequenceNo);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  });

  it.each(["silent", "silent-body"] as const)(
    "gives up an overdue send at the next position and repeats it (%s)",
    async (network) => {
      await startTrip();
      server.network.push(network);

      await arriveAt(1);
      await arriveAt(2, 29);
      expect(rowsOnPhone()).toEqual(["place 1 sending", "place 2 pending"]);

      await arriveAt(3, 1);
      expect(rowsOnPhone()).toEqual(["place 1 failed_retryable"]);

      // The first wait before a retry is still 10 s.
      await arriveAt(4, 9);
      expect(rowsOnPhone()).toEqual(["place 1 failed_retryable"]);
      await arriveAt(5, 1);
      expect(rowsOnPhone()).toEqual([]);
      expect(server.locationRequests).toEqual([
        ["place 1"],
        ["place 2", "place 3"],
        ["place 4"],
        ["place 1", "place 5"],
      ]);
      // The server had stored place 1 the first time; it counts once.
      expect(server.stored.map(placeOf)).toEqual([
        "place 1",
        "place 2",
        "place 3",
        "place 4",
        "place 5",
      ]);
      expect(server.mostOpenLocationRequests).toBe(1);
    },
  );

  it("refreshes an expired sign-in once and repeats the send", async () => {
    const { driver } = await startTrip();
    server.tokenGeneration = 2;

    // Another request of the App is refused at the same moment.
    const position = arriveAt(1);
    const otherRequest = driver
      .getDriverClient()
      .get<unknown>("/api/driver/tasks");
    await position;
    expect(server.paths.slice(0, 2).sort()).toEqual([
      LOCATION_PATH,
      "/api/driver/tasks",
    ]);
    await arriveAt(2);

    await expect(otherRequest).resolves.toEqual({ items: [] });
    expect(server.refreshes).toBe(1);
    expect(server.paths.filter((p) => p === REFRESH_PATH)).toHaveLength(1);
    expect(server.locationRequests).toEqual([["place 1"], ["place 2"]]);
    expect(rowsOnPhone()).toEqual([]);
    expect(driver.isDriverIdentityProvisioned()).toBe(true);
  });

  it("delivers all three positions when saving the rotated session fails once", async () => {
    const { driver, heartbeat } = await startTrip();
    server.tokenGeneration = 2;
    let failures = 0;
    phone.onSetItem = (key, _value, commit) => {
      if (key === "drts.driver.session" && !failures) {
        failures += 1;
        throw new Error("Device locked");
      }
      commit();
    };

    await arriveAt(1);
    await arriveAt(2);
    await arriveAt(3);
    expect(failures).toBe(1);
    expect(server.paths.filter((path) => path === REFRESH_PATH)).toHaveLength(1);
    expect(driver.getProvisionedSession()).toMatchObject(session(2));
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(server.stored.map(placeOf)).toEqual(["place 1", "place 2", "place 3"]);
    expect(rowsOnPhone()).toEqual([]);

    // Android can stop the process before it returns to the foreground.
    vi.resetModules();
    const restarted = await import("@/lib/api-client");
    await restarted.initializeDriverIdentity();
    expect(restarted.getProvisionedSession()).toMatchObject(session(2));
  });

  it("keeps the latest rotation through repeated save failures and foreground reads", async () => {
    const { driver } = await startTrip();
    const key = "drts.driver.session";
    const epoch = driver.getDriverSessionEpoch();
    phone.onSetItem = (name, _value, commit) => {
      if (name === key) throw new Error("Device locked");
      commit();
    };
    const tasks = () => driver.getDriverClient().get("/api/driver/tasks");
    for (const generation of [2, 2, 3]) {
      server.tokenGeneration = generation;
      await expect(tasks()).resolves.toEqual({ items: [] });
      await driver.initializeDriverIdentity();
      expect(driver.getProvisionedSession()).toMatchObject(session(generation));
    }
    expect(phone.secureStore.get(key)).toBe(JSON.stringify(session(1)));
    phone.onSetItem = undefined;
    await driver.initializeDriverIdentity();
    await expect(tasks()).resolves.toEqual({ items: [] });
    expect(phone.secureStore.get(key)).toBe(JSON.stringify(session(3)));
    expect([...server.consumedRefreshTokens]).toEqual(["refresh-1", "refresh-2"]);
    expect(driver.getDriverSessionEpoch()).toBe(epoch);
  });

  it("gives up an unanswered refresh too, so later positions still arrive", async () => {
    const { driver } = await startTrip();
    server.tokenGeneration = 2;
    // The location request is refused, then the refresh never gets through.
    const answer = server.answer.bind(server);
    let refreshReachesServer = false;
    vi.spyOn(server, "answer").mockImplementation((url, authorization, body) =>
      url.endsWith(REFRESH_PATH) && !refreshReachesServer
        ? { status: 503, body: "" }
        : answer(url, authorization, body),
    );
    server.network.push("ok", "silent");

    await arriveAt(1);
    expect(rowsOnPhone()).toEqual(["place 1 sending"]);
    refreshReachesServer = true;

    await arriveAt(2, 30);
    await arriveAt(3, 15);

    expect(server.refreshes).toBe(1);
    expect(rowsOnPhone()).toEqual([]);
    expect(server.stored.map(placeOf).sort()).toEqual([
      "place 1",
      "place 2",
      "place 3",
    ]);
    expect(driver.isDriverIdentityProvisioned()).toBe(true);
  });

  it("retries after 10 s without a new position once the App is in front", async () => {
    await startTrip();
    server.network.push("cut");
    await arriveAt(1);
    expect(rowsOnPhone()).toEqual(["place 1 failed_retryable"]);

    await vi.advanceTimersByTimeAsync(10_000);
    await settle();

    expect(server.locationRequests).toEqual([["place 1"]]);
    expect(rowsOnPhone()).toEqual([]);
  });

  it("stops tracking without waiting for a send", async () => {
    const { heartbeat } = await startTrip();
    server.network.push("silent");
    await arriveAt(1);

    let stopped = false;
    void heartbeat.stopDriverLocationHeartbeat().then(() => {
      stopped = true;
    });
    await settle();

    expect(stopped).toBe(true);
    // The last position is saved again as the end of the trip.
    expect(rowsOnPhone()).toEqual(["place 1 sending", "place 1 pending"]);
  });
});

describe("errors of the phone's fetch on the trip screen", () => {
  async function failure(network: Network, whileWaiting?: () => Promise<void>) {
    const { driver } = await startTrip();
    server.network.push(network);
    const request = driver
      .getDriverClient()
      .get<unknown>("/api/driver/tasks")
      .then(
        () => null,
        (error: unknown) => error,
      );
    await settle();
    await whileWaiting?.();
    return request;
  }

  it.each(["cut", "cut-body"] as const)(
    "a lost connection stays a temporary error (%s)",
    async (network) => {
      const error = await failure(network);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe("Network request failed");
      expect((await loadTripErrorCheck())(error)).toBe(true);
    },
  );

  it.each(["silent", "silent-body"] as const)(
    "a timeout in the background stays a temporary error (%s)",
    async (network) => {
      const error = await failure(network, () => arriveAt(1, 30));
      expect((error as Error).name).toBe("AbortError");
      expect((await loadTripErrorCheck())(error)).toBe(true);
    },
  );

  it("ApiClient's own timeout still ends a request in the foreground", async () => {
    // No trip here: the location queue's timer would end the request as well.
    const driver = await import("@/lib/api-client");
    await driver.initializeDriverIdentity();
    server.network.push("silent");
    let error: unknown = null;
    void driver
      .getDriverClient()
      .get<unknown>("/api/driver/tasks")
      .catch((reason: unknown) => {
        error = reason;
      });
    await settle();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(error).toBeNull();
    await vi.advanceTimersByTimeAsync(1);

    expect(error).toMatchObject({ name: "AbortError" });
    expect((await loadTripErrorCheck())(error)).toBe(true);
  });

  it("an answer from the server is not a temporary error", async () => {
    const { driver } = await startTrip();
    vi.spyOn(server, "answer").mockReturnValue({
      status: 403,
      body: JSON.stringify({
        error: {
          code: "FORBIDDEN",
          message: "No",
          retryable: false,
          traceId: "trace",
        },
      }),
    });
    const error = await driver
      .getDriverClient()
      .get<unknown>("/api/driver/tasks")
      .catch((reason: unknown) => reason);
    expect(error).toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    expect((await loadTripErrorCheck())(error)).toBe(false);
  });
});

describe("which fetch each App uses", () => {
  const answered = () =>
    vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () =>
        new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }),
    );

  it("no request of the phone App goes through React Native's own fetch", async () => {
    const ownFetch = answered();
    vi.stubGlobal("fetch", ownFetch);
    const driver = await import("@/lib/api-client");
    await driver.initializeDriverIdentity();
    await driver.getDriverClient().get("/api/driver/tasks");
    server.tokenGeneration = 2;
    await driver.refreshDriverSessionSingleFlight();
    await driver.revokeDriverDeviceBinding();

    vi.resetModules();
    vi.stubEnv("EXPO_PUBLIC_DRIVER_ID", "driver-001");
    const developer = await import("@/lib/api-client");
    await developer.initializeDriverIdentity();
    // The server only knows signed-in devices; that it was asked is enough.
    await developer
      .getDriverClient()
      .get("/api/driver/development")
      .catch(() => undefined);

    expect(server.paths).toEqual([
      "/api/driver/tasks",
      REFRESH_PATH,
      "/api/auth/driver/device/revoke",
      "/api/driver/development",
    ]);
    expect(ownFetch).not.toHaveBeenCalled();
  });

  it("a phone sends no body where the App gives none", async () => {
    const driver = await import("@/lib/api-client");
    await driver.initializeDriverIdentity();
    const client = driver.getDriverClient();
    await client.get("/api/driver/tasks");
    await client.post("/api/driver/without-body");
    await client.post("/api/driver/with-body", { body: { note: "收到" } });
    await client.delete("/api/driver/removed");

    expect(server.bodies).toEqual(["", "", '{"note":"收到"}', ""]);
  });

  it("the web version of the driver App uses the browser's fetch", async () => {
    platform = "web";
    const driver = await import("@/lib/api-client");
    await driver.initializeDriverIdentity();
    const browserFetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async (url) =>
        new Response(
          JSON.stringify({
            data: url.endsWith(REFRESH_PATH) ? session(2) : { ok: true },
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", browserFetch);

    await driver.getDriverClient().get("/api/driver/tasks");
    await driver.refreshDriverSessionSingleFlight();

    expect(browserFetch.mock.calls.map(([url]) => url)).toEqual([
      `${API}/api/driver/tasks`,
      `${API}${REFRESH_PATH}`,
    ]);
    expect(server.paths).toEqual([]);
  });

  it("every client without its own fetch reads the global one at each call", async () => {
    const api = await import("@drts/api-client");
    const clients = [
      new api.ApiClient({ baseUrl: API }),
      api.createPublicClient(API),
      api.createDriverClient(API, "driver-001"),
      api.createDriverBearerClient(API, "access"),
      api.createBearerClient(API, "access"),
      api.createTenantBearerClient(API, "access", "tenant-001"),
      api.createPlatformAdminClient(API, "admin-001"),
      api.createFleetPartnerPortalClient(API, "fleet-001"),
      api.createHostClient(API, "partner-001"),
    ];
    for (const client of clients) {
      const first = answered();
      vi.stubGlobal("fetch", first);
      await client.get("/api/first");
      const second = answered();
      vi.stubGlobal("fetch", second);
      await client.get("/api/second");

      expect(first.mock.calls.map(([url]) => url)).toEqual([
        `${API}/api/first`,
      ]);
      expect(second.mock.calls.map(([url]) => url)).toEqual([
        `${API}/api/second`,
      ]);
    }
  });

  it("a client with its own fetch leaves the global one alone", async () => {
    const api = await import("@drts/api-client");
    const globalFetch = answered();
    vi.stubGlobal("fetch", globalFetch);
    const ownFetch = answered();
    const clients = [
      new api.ApiClient({ baseUrl: API, fetch: ownFetch }),
      api.createPublicClient(API, { fetch: ownFetch }),
      api.createDriverClient(API, "driver-001", { fetch: ownFetch }),
      api.createDriverBearerClient(API, "access", { fetch: ownFetch }),
    ];
    for (const client of clients) await client.get("/api/own");

    expect(ownFetch).toHaveBeenCalledTimes(clients.length);
    // A browser's fetch refuses to run as a method of another object.
    expect(ownFetch.mock.contexts.every((self) => self === undefined)).toBe(
      true,
    );
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

describe("session switch and refresh isolation across drivers", () => {
  const REGISTER_PATH = "/api/auth/driver/device/register";
  const REVOKE_PATH = "/api/auth/driver/device/revoke";
  const TASKS_PATH = "/api/driver/tasks";

  type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
  };

  function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeDriverSession(
    driverId: string,
    bindingId: string,
    accessToken: string,
    refreshToken: string,
  ) {
    return {
      driverId,
      deviceId: "device-001",
      bindingId,
      accessToken,
      refreshToken,
      tokenType: "Bearer" as const,
      expiresIn: "900",
      refreshExpiresIn: "2592000",
      issuedAt: new Date().toISOString(),
      identity: {
        actorType: "driver_user" as const,
        actorId: driverId,
        tenantId: "tnt-demo-001",
        realm: "driver" as const,
        authMode: "jwt_bearer" as const,
        roleFamilies: ["driver"],
        roles: ["driver"],
        scopes: ["driver:read", "driver:write"],
        supportedExecutionModes: ["supervisor_managed_execution"],
      },
    };
  }

  function jsonOk(data: unknown, status = 200) {
    return { status, body: JSON.stringify({ data }) };
  }

  function jsonErr(status: number, code: string, message = code) {
    return {
      status,
      body: JSON.stringify({
        error: { code, message, retryable: false, traceId: "trace" },
      }),
    };
  }

  function detailedRowsOnPhone(): Array<{
    status: string;
    eventId: string;
    driverId: string;
    taskId: string | null;
    place: string;
  }> {
    const database = new DatabaseSync(
      path.join(phone.documentsDir, "drts-driver-location-queue.db"),
    );
    try {
      return database
        .prepare(
          "SELECT event_id, status, payload_json FROM pending_location_events ORDER BY sequence_no",
        )
        .all()
        .map((row) => {
          const payload = JSON.parse(
            String(row.payload_json),
          ) as DriverLocationHeartbeatEnvelope;
          return {
            status: String(row.status),
            eventId: String(row.event_id),
            driverId: payload.driverId,
            taskId: payload.taskId,
            place: placeOf(payload),
          };
        });
    } finally {
      database.close();
    }
  }

  async function setupMultiDriver() {
    phone.secureStore.set(
      "drts.driver.session",
      JSON.stringify(
        makeDriverSession("drv-a", "binding-a-1", "access-a-1", "refresh-a-1"),
      ),
    );
    const driver = await import("@/lib/api-client");
    const heartbeat = await import("../../lib/driver-location-heartbeat");
    const queue = await import("../../lib/driver-location-offline-queue");
    await driver.initializeDriverIdentity();

    const syncResult = await heartbeat.syncDriverLocationHeartbeat({
      taskId: "task-a",
      driverId: "drv-a",
      vehicleId: "VEH-a",
      status: "on_trip",
    });
    expect(syncResult.status).toBe("active");
    await settle();

    return { driver, heartbeat, queue };
  }

  async function switchDriver(
    driver: typeof import("@/lib/api-client"),
    heartbeat: typeof import("../../lib/driver-location-heartbeat"),
    target: { driverId: string; taskId: string; vehicleId: string; token: string },
  ) {
    await driver.revokeDriverDeviceBinding();
    await settle();
    expect(driver.isDriverIdentityProvisioned()).toBe(false);

    vi.setSystemTime(Date.now() + 10_000);
    await driver.activateDriverDevice(target.token);
    await settle();
    expect(driver.getDriverId()).toBe(target.driverId);

    const result = await heartbeat.syncDriverLocationHeartbeat({
      taskId: target.taskId,
      driverId: target.driverId,
      vehicleId: target.vehicleId,
      status: "on_trip",
    });
    expect(result.status).toBe("active");
    await settle();
  }

  function createMultiDriverController() {
    const tokenOwners = new Map<string, string>([
      ["Bearer access-a-1", "drv-a"],
      ["Bearer access-a-2", "drv-a"],
      ["Bearer access-a-relogin-1", "drv-a"],
      ["Bearer access-a-relogin-2", "drv-a"],
      ["Bearer access-b-1", "drv-b"],
      ["Bearer access-b-2", "drv-b"],
    ]);
    const refreshCalls: Array<{ refreshToken: string }> = [];
    const batchCalls: Array<{
      owner: string | null;
      auth: string | undefined;
      items: DriverLocationHeartbeatEnvelope[];
      status: number;
      errorCode?: string;
    }> = [];
    const stored: Array<{ owner: string; item: DriverLocationHeartbeatEnvelope }> =
      [];

    let nextRegisterSession = makeDriverSession(
      "drv-b",
      "binding-b-1",
      "access-b-1",
      "refresh-b-1",
    );

    const handleBatch = (
      authorization: string | undefined,
      body: string,
      statusOverride?: { status: number; code: string },
    ) => {
      const owner = (authorization && tokenOwners.get(authorization)) ?? null;
      const { items } = JSON.parse(body) as DriverLocationHeartbeatBatchRequest;
      if (statusOverride) {
        batchCalls.push({
          owner,
          auth: authorization,
          items,
          status: statusOverride.status,
          errorCode: statusOverride.code,
        });
        return jsonErr(statusOverride.status, statusOverride.code);
      }
      if (!owner) {
        batchCalls.push({
          owner: null,
          auth: authorization,
          items,
          status: 401,
          errorCode: "JWT_INVALID",
        });
        return jsonErr(401, "JWT_INVALID");
      }
      if (items.some((item) => item.driverId !== owner)) {
        batchCalls.push({
          owner,
          auth: authorization,
          items,
          status: 403,
          errorCode: "DRIVER_IDENTITY_MISMATCH",
        });
        return jsonErr(403, "DRIVER_IDENTITY_MISMATCH");
      }
      batchCalls.push({ owner, auth: authorization, items, status: 200 });
      return jsonOk({
        items: items.map((item) => {
          const duplicate = stored.some((entry) => entry.item.eventId === item.eventId);
          if (!duplicate) stored.push({ owner, item });
          return {
            eventId: item.eventId,
            accepted: true,
            duplicate,
            currentLocationUpdated: !duplicate,
            serverReceivedAt: new Date().toISOString(),
          };
        }),
      });
    };

    const defaultRefresh = (refreshToken: string) => {
      if (refreshToken === "refresh-a-1") {
        return jsonOk(
          makeDriverSession("drv-a", "binding-a-1", "access-a-2", "refresh-a-2"),
        );
      }
      if (refreshToken === "refresh-a-relogin-1") {
        return jsonOk(
          makeDriverSession(
            "drv-a",
            "binding-a-2",
            "access-a-relogin-2",
            "refresh-a-relogin-2",
          ),
        );
      }
      if (refreshToken === "refresh-b-1") {
        return jsonOk(
          makeDriverSession("drv-b", "binding-b-1", "access-b-2", "refresh-b-2"),
        );
      }
      return jsonErr(401, "DRIVER_DEVICE_REFRESH_INVALID");
    };

    return {
      tokenOwners,
      refreshCalls,
      batchCalls,
      stored,
      setNextRegisterSession(
        s: ReturnType<typeof makeDriverSession>,
      ) {
        nextRegisterSession = s;
      },
      handleBatch,
      defaultRefresh,
      handleCommon(
        requestPath: string,
        authorization: string | undefined,
        body: string,
      ): { status: number; body: string } | null {
        if (requestPath === REGISTER_PATH) {
          return jsonOk(nextRegisterSession, 201);
        }
        if (requestPath === REVOKE_PATH) {
          return jsonOk({ revoked: true });
        }
        if (requestPath === REFRESH_PATH) {
          const { refreshToken } = JSON.parse(body) as { refreshToken: string };
          refreshCalls.push({ refreshToken });
          return defaultRefresh(refreshToken);
        }
        if (requestPath === TASKS_PATH) {
          const owner = (authorization && tokenOwners.get(authorization)) ?? null;
          if (!owner) return jsonErr(401, "JWT_INVALID");
          return jsonOk({ owner, items: [] });
        }
        return null;
      },
    };
  }

  it("does not count a pending save of the rejected token as a new refresh", async () => {
    const { driver } = await startTrip();
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    phone.onSetItem = async (key, value, commit) => {
      if (key === "drts.driver.session" && value.includes("access-2")) {
        entered.resolve();
        await release.promise;
      }
      commit();
    };
    server.tokenGeneration = 2;
    const saving = driver.refreshDriverSessionSingleFlight();
    await entered.promise;
    server.tokenGeneration = 3;
    const request = driver.getDriverClient().get(TASKS_PATH);
    await settle();
    release.resolve();
    await saving;
    await expect(request).resolves.toEqual({ items: [] });
    expect([...server.consumedRefreshTokens]).toEqual(["refresh-1", "refresh-2"]);
    expect(driver.getProvisionedSession()).toMatchObject(session(3));
  });

  function serveBothDrivers() {
    const ctrl = createMultiDriverController();
    server.answerAsync = (url, authorization, body) => {
      const path = url.slice(API.length);
      if (path === LOCATION_PATH) return ctrl.handleBatch(authorization, body);
      return ctrl.handleCommon(path, authorization, body) ?? jsonErr(404, "NOT_FOUND");
    };
    return ctrl;
  }

  const tripB = {
    driverId: "drv-b",
    taskId: "task-b",
    vehicleId: "VEH-b",
    status: "on_trip",
  };

  const tripA = { driverId: "drv-a", taskId: "task-a", status: "on_trip" };

  it.each(["trip", "availability"] as const)(
    "ignores a signed-out %s retry and late watch and background fixes",
    async (target) => {
      const ctrl = serveBothDrivers();
      const { driver, heartbeat } = await setupMultiDriver();
      const priorWatch = phone.onWatch!;
      await driver.revokeDriverDeviceBinding();
      expect(driver.isDriverIdentityProvisioned()).toBe(false);
      expect(phone.onWatch).toBeUndefined();

      const result = await (target === "trip"
        ? heartbeat.syncDriverLocationHeartbeat(tripA)
        : heartbeat.syncDriverOnlineAvailableHeartbeat());
      expect.soft(result).toEqual({
        status: "idle",
        message: null,
        latestUpdate: null,
      });
      expect
        .soft(heartbeat.getTrackedOrPendingDriverHeartbeatWorkState())
        .toBeNull();
      expect.soft(phone.onWatch).toBeUndefined();
      const watchFix = sampleAt(1, Date.now());
      priorWatch(watchFix);
      phone.onWatch?.(watchFix);
      expect.soft(heartbeat.getLatestDriverLocationUpdate()).toBeNull();
      await arriveAt(2);
      expect(heartbeat.getLatestDriverLocationUpdate()).toBeNull();
      expect(rowsOnPhone()).toEqual([]);
      expect(ctrl.batchCalls).toEqual([]);
    },
  );

  it.each(["same process", "after restart"] as const)(
    "never turns a signed-out retry into a session for cached fixes (%s)",
    async (mode) => {
      const ctrl = serveBothDrivers();
      const { driver, heartbeat, queue } = await setupMultiDriver();
      await arriveAt(1);
      const t = Date.now();
      vi.setSystemTime(t + 1_000);
      await driver.revokeDriverDeviceBinding();
      const key = "drts.driver.locationSampleBoundary";
      const signedOut = phone.secureStore.get(key);
      expect(signedOut).toBeDefined();

      // No position arrives during the retry. Stopping it must not give the
      // driver ownership of any part of the gap before the next activation.
      vi.setSystemTime(t + 1_010);
      const retry = await heartbeat.syncDriverLocationHeartbeat(tripA);
      vi.setSystemTime(t + 1_050);
      await heartbeat.stopDriverLocationHeartbeat({
        skipStateSnapshot: true,
        clearLatestUpdate: true,
      });
      expect.soft(retry.status).toBe("idle");
      expect.soft(phone.secureStore.get(key)).toBe(signedOut);
      expect(rowsOnPhone()).toEqual([]);

      ctrl.setNextRegisterSession(
        makeDriverSession(
          "drv-a",
          "binding-a-2",
          "access-a-relogin-1",
          "refresh-a-relogin-1",
        ),
      );
      vi.setSystemTime(t + 5_000);
      expect(await driver.activateDriverDevice("activate-a")).toBe("activated");
      const fresh = sampleAt(3, Date.now());
      await settle();
      if (mode === "after restart") {
        await queue.__resetDriverLocationOfflineQueueForTests();
        vi.resetModules();
        vi.setSystemTime(t + 6_500);
        await (await import("@/lib/api-client")).initializeDriverIdentity();
      }
      const tracking = await import("../../lib/driver-location-heartbeat");
      phone.lastKnown = sampleAt(2, t + 3_000);
      const started = await tracking.syncDriverLocationHeartbeat(tripA);
      await settle();
      expect(started.status).toBe("active");
      expect.soft(started.latestUpdate).toBeNull();
      expect.soft(ctrl.stored.map(({ item }) => placeOf(item))).toEqual([
        "place 1",
      ]);
      expect.soft(ctrl.batchCalls).toHaveLength(1);
      expect(rowsOnPhone()).toEqual([]);

      await phone.onLocations!({ data: { locations: [fresh] } });
      await settle();
      expect(ctrl.stored.at(-1)).toMatchObject({
        owner: "drv-a",
        item: {
          taskId: tripA.taskId,
          lng: fresh.coords.longitude,
          recordedAt: new Date(fresh.timestamp).toISOString(),
        },
      });
      expect(rowsOnPhone()).toEqual([]);
    },
  );

  it.each([
    ["signed out", "running"],
    ["B saved", "running"],
    ["B saved", "tracking starts late"],
    ["B writes rejected", "running"],
    ["B writes rejected", "restarted"],
    ["B writes rejected", "tracking starts late"],
    ["logout and B writes rejected", "running"],
    ["logout and B writes rejected", "tracking starts late"],
    ["signed out", "restarted"],
  ] as const)(
    "keeps fixes from A's signed-out interval out of cache, watch and background delivery (%s, %s)",
    async (interval, activation) => {
      const ctrl = serveBothDrivers();
      const { driver, heartbeat } = await setupMultiDriver();
      const key = "drts.driver.locationSampleBoundary";
      const rejectBoundaryWrite = (
        name: string,
        _value: string,
        commit: () => void,
      ) => {
        if (name === key) throw new Error("Boundary storage unavailable");
        commit();
      };
      await arriveAt(1);
      vi.setSystemTime(START + 41_000);
      if (interval === "logout and B writes rejected")
        phone.onSetItem = rejectBoundaryWrite;
      await driver.revokeDriverDeviceBinding();
      const savedA = phone.secureStore.get(key)!;
      if (interval !== "logout and B writes rejected") {
        expect(JSON.parse(savedA)).toMatchObject({
          priorDriverIdBeforeLogout: "drv-a",
          priorDriverEndedAtMs: Date.now(),
        });
      }

      const t = START + 100_000;
      const unowned = sampleAt(2, t);
      if (interval !== "signed out") {
        if (interval === "B writes rejected") phone.onSetItem = rejectBoundaryWrite;
        vi.setSystemTime(START + 60_000);
        await driver.activateDriverDevice("activate-b");
        expect((await heartbeat.syncDriverLocationHeartbeat(tripB)).status).toBe(
          "active",
        );
        await arriveAt(2);
        expect(ctrl.stored.at(-1)).toMatchObject({
          owner: "drv-b",
          item: {
            taskId: "task-b",
            lng: unowned.coords.longitude,
            recordedAt: new Date(t).toISOString(),
          },
        });
        vi.setSystemTime(t + 1_000);
        await driver.revokeDriverDeviceBinding();
        if (interval !== "B saved") expect(phone.secureStore.get(key)).toBe(savedA);
      }
      expect(phone.secureStore.has("drts.driver.session")).toBe(false);
      const priorDeliveries = ctrl.batchCalls.length;
      phone.onSetItem = undefined;
      vi.setSystemTime(t + 4_000);
      vi.resetModules();
      const active = await import("@/lib/api-client");
      if (activation !== "tracking starts late")
        await import("../../lib/driver-location-heartbeat");
      await active.initializeDriverIdentity();
      ctrl.setNextRegisterSession(
        makeDriverSession(
          "drv-a",
          "binding-a-2",
          "access-a-relogin-1",
          "refresh-a-relogin-1",
        ),
      );
      vi.setSystemTime(t + 7_000);
      expect(await active.activateDriverDevice("activate-a")).toBe("activated");
      const fresh = sampleAt(3, Date.now());
      if (activation !== "running") {
        vi.setSystemTime(t + 9_000);
        await active.refreshDriverSessionSingleFlight();
        vi.resetModules();
        vi.setSystemTime(t + 11_000);
        await (await import("@/lib/api-client")).initializeDriverIdentity();
      }

      phone.lastKnown = unowned;
      const tracking = await import("../../lib/driver-location-heartbeat");
      const result = await tracking.syncDriverLocationHeartbeat({
        driverId: "drv-a",
        taskId: "task-a-2",
        status: "on_trip",
      });
      await settle();
      expect(result.status).toBe("active");
      expect.soft(result.latestUpdate).toBeNull();
      phone.onWatch!(sampleAt(4, fresh.timestamp - 1));
      expect.soft(tracking.getLatestDriverLocationUpdate()).toBeNull();
      await phone.onLocations!({ data: { locations: [unowned] } });
      await settle();
      expect.soft(tracking.getLatestDriverLocationUpdate()).toBeNull();
      expect.soft(ctrl.batchCalls.slice(priorDeliveries)).toEqual([]);
      expect(rowsOnPhone()).toEqual([]);

      // The exact activation instant is valid, even before refresh and restart.
      await phone.onLocations!({ data: { locations: [fresh, unowned] } });
      await settle();
      expect(ctrl.stored.at(-1)).toMatchObject({
        owner: "drv-a",
        item: {
          taskId: "task-a-2",
          lng: fresh.coords.longitude,
          recordedAt: new Date(fresh.timestamp).toISOString(),
        },
      });
      expect(rowsOnPhone()).toEqual([]);
    },
  );

  it("keeps both gaps closed after two same-driver logins starting with a legacy logout record", async () => {
    const ctrl = serveBothDrivers();
    const { driver } = await setupMultiDriver();
    await arriveAt(1);
    const t = Date.now();
    vi.setSystemTime(t + 1_000);
    await driver.revokeDriverDeviceBinding();
    const key = "drts.driver.locationSampleBoundary";
    const legacy = JSON.parse(phone.secureStore.get(key)!);
    delete legacy.registrationTimeMs;
    delete legacy.previousSessions;
    delete legacy.observedSamples;
    phone.secureStore.set(key, JSON.stringify(legacy));

    vi.resetModules();
    const active = await import("@/lib/api-client");
    await import("../../lib/driver-location-heartbeat");
    await active.initializeDriverIdentity();
    for (const [binding, offset] of [
      ["binding-a-2", 3_000],
      ["binding-a-3", 6_000],
    ] as const) {
      ctrl.setNextRegisterSession(
        makeDriverSession(
          "drv-a",
          binding,
          "access-a-relogin-1",
          "refresh-a-relogin-1",
        ),
      );
      vi.setSystemTime(t + offset);
      await active.activateDriverDevice("activate-a");
      if (binding === "binding-a-2") {
        vi.setSystemTime(t + 4_000);
        await active.revokeDriverDeviceBinding();
      }
    }
    await settle();

    vi.resetModules();
    vi.setSystemTime(t + 8_000);
    await (await import("@/lib/api-client")).initializeDriverIdentity();
    const tracking = await import("../../lib/driver-location-heartbeat");
    const trip = { driverId: "drv-a", taskId: "task-a-3", status: "on_trip" };
    expect((await tracking.syncDriverLocationHeartbeat(trip)).status).toBe("active");
    const gaps = [sampleAt(2, t + 2_000), sampleAt(4, t + 5_000)];
    await phone.onLocations!({ data: { locations: gaps } });
    expect(tracking.getLatestDriverLocationUpdate()).toBeNull();
    // Neither delayed fix had been delivered to the App before logout.
    for (const fix of [sampleAt(3, t + 500), sampleAt(5, t + 3_500)]) {
      await phone.onLocations!({ data: { locations: [fix, ...gaps] } });
      await settle();
      expect(tracking.getLatestDriverLocationUpdate()?.longitude).toBe(
        fix.coords.longitude,
      );
    }
    expect(ctrl.stored.map(({ item }) => placeOf(item))).toEqual([
      "place 1",
      "place 3",
      "place 5",
    ]);
    expect(rowsOnPhone()).toEqual([]);
  });

  it.each(["running", "restarted"])(
    "keeps A's fixes out of B's watch and delayed batches when the corrected clock catches up (%s)",
    async (processState) => {
      const ctrl = serveBothDrivers();
      const { driver } = await setupMultiDriver();
      await arriveAt(1);
      const first = sampleAt(1, Date.now());
      await arriveAt(2, 1);
      const last = sampleAt(2, Date.now());
      expect(ctrl.stored.map(({ item }) => placeOf(item))).toEqual(["place 1", "place 2"]);

      vi.setSystemTime(last.timestamp + 1_000);
      await driver.revokeDriverDeviceBinding();
      vi.setSystemTime(last.timestamp - 2_000);
      expect(await driver.activateDriverDevice("activate-b")).toBe("activated");
      await settle();
      if (processState === "restarted") vi.resetModules();
      vi.setSystemTime(last.timestamp + 1_000);
      const active = await import("@/lib/api-client");
      const tracking = await import("../../lib/driver-location-heartbeat");
      await active.initializeDriverIdentity();
      expect((await tracking.syncDriverLocationHeartbeat(tripB)).status).toBe("active");
      phone.onWatch!(last);
      expect.soft(tracking.getLatestDriverLocationUpdate()).toBeNull();
      for (const sample of [last, first]) {
        await phone.onLocations!({ data: { locations: [sample] } });
        await settle();
        expect.soft(tracking.getLatestDriverLocationUpdate()).toBeNull();
      }
      expect(ctrl.batchCalls.filter(({ owner }) => owner === "drv-b")).toEqual([]);
      expect(rowsOnPhone()).toEqual([]);

      // B can have a different fix at the same wall-clock instant. A late
      // duplicate at the end of a native batch must not hide it.
      const fresh = sampleAt(3, last.timestamp);
      await phone.onLocations!({ data: { locations: [fresh, last] } });
      await settle();
      expect(ctrl.stored.map(({ owner, item }) => [owner, placeOf(item)])).toEqual([
        ["drv-a", "place 1"],
        ["drv-a", "place 2"],
        ["drv-b", "place 3"],
      ]);
      expect(rowsOnPhone()).toEqual([]);
    },
  );

  it.each(["saved", "writes rejected"])(
    "rejects pre-activation cache on a signed-out restart (A's boundary %s)",
    async (storage) => {
      const ctrl = serveBothDrivers();
      const key = "drts.driver.locationSampleBoundary";
      if (storage === "writes rejected") {
        phone.onSetItem = (name, _value, commit) => {
          if (name === key) throw new Error("Boundary storage unavailable");
          commit();
        };
      }
      const { driver } = await setupMultiDriver();
      await arriveAt(1);
      const cached = sampleAt(1, Date.now());
      expect(ctrl.stored.map(({ owner }) => owner)).toEqual(["drv-a"]);
      vi.setSystemTime(cached.timestamp + 1_000);
      await driver.revokeDriverDeviceBinding();
      expect(phone.secureStore.has("drts.driver.session")).toBe(false);
      expect(phone.secureStore.has(key)).toBe(storage === "saved");

      vi.setSystemTime(cached.timestamp + 6_000);
      vi.resetModules();
      phone.onSetItem = undefined;
      phone.lastKnown = cached;
      const active = await import("@/lib/api-client");
      const tracking = await import("../../lib/driver-location-heartbeat");
      await active.initializeDriverIdentity();
      expect(active.isDriverIdentityProvisioned()).toBe(false);
      vi.setSystemTime(cached.timestamp + 10_000);
      expect(await active.activateDriverDevice("activate-b")).toBe("activated");
      expect((await tracking.syncDriverLocationHeartbeat(tripB)).status).toBe("active");
      await settle();
      expect.soft(tracking.getLatestDriverLocationUpdate()).toBeNull();
      expect(ctrl.batchCalls.filter(({ owner }) => owner === "drv-b")).toEqual([]);
      expect(rowsOnPhone()).toEqual([]);
      await arriveAt(2, 0);
      expect(ctrl.stored.map(({ owner, item }) => [owner, placeOf(item)])).toEqual([
        ["drv-a", "place 1"],
        ["drv-b", "place 2"],
      ]);
    },
  );

  it("uses registration time after a second restart with a missing boundary, even across token refresh", async () => {
    const ctrl = serveBothDrivers();
    phone.onSetItem = (key, _value, commit) => {
      if (key === "drts.driver.locationSampleBoundary") throw new Error("Locked");
      commit();
    };
    const { driver } = await setupMultiDriver();
    await arriveAt(1);
    const cached = sampleAt(1, Date.now());
    await driver.revokeDriverDeviceBinding();
    vi.resetModules();
    vi.setSystemTime(cached.timestamp + 5_000);
    const signedOut = await import("@/lib/api-client");
    await signedOut.initializeDriverIdentity();
    await signedOut.registerDriverDevice("012345", "0912345678");
    const ownFix = sampleAt(2, Date.now() + 1_000);
    vi.setSystemTime(cached.timestamp + 8_000);
    await signedOut.refreshDriverSessionSingleFlight();
    expect(phone.secureStore.has("drts.driver.locationSampleBoundary")).toBe(false);

    vi.resetModules();
    vi.setSystemTime(cached.timestamp + 10_000);
    phone.onSetItem = undefined;
    phone.lastKnown = cached;
    const active = await import("@/lib/api-client");
    await active.initializeDriverIdentity();
    const tracking = await import("../../lib/driver-location-heartbeat");
    expect((await tracking.syncDriverLocationHeartbeat(tripB)).status).toBe("active");
    await settle();
    expect.soft(tracking.getLatestDriverLocationUpdate()).toBeNull();
    expect(ctrl.batchCalls.filter(({ owner }) => owner === "drv-b")).toEqual([]);
    // B's fix predates both refresh and restart but follows registration.
    await phone.onLocations!({ data: { locations: [ownFix] } });
    await settle();
    expect(ctrl.stored.map(({ owner, item }) => [owner, placeOf(item)])).toEqual([
      ["drv-a", "place 1"],
      ["drv-b", "place 2"],
    ]);
    expect(rowsOnPhone()).toEqual([]);
  });

  it.each(["running", "restarted"])(
    "recovers a future driver switch after clock correction (%s)",
    async (processState) => {
      const ctrl = serveBothDrivers();
      const skew = 86_400_000;
      vi.setSystemTime(START + skew);
      const { driver, heartbeat } = await setupMultiDriver();
      await arriveAt(1);
      const previousFix = Date.now();
      const target = { driverId: "drv-b", taskId: "task-b", vehicleId: "VEH-b" };
      await switchDriver(driver, heartbeat, { ...target, token: "activate-b" });
      const corrected = Date.now() - skew;
      vi.setSystemTime(corrected);
      const key = "drts.driver.locationSampleBoundary";
      const boundary = () => JSON.parse(phone.secureStore.get(key)!);

      if (processState === "restarted") {
        vi.resetModules();
        const restarted = await import("@/lib/api-client");
        const tracking = await import("../../lib/driver-location-heartbeat");
        await restarted.initializeDriverIdentity();
        await tracking.syncDriverLocationHeartbeat({ ...target, status: "on_trip" });
        await settle();
        expect(boundary().driverSwitchMinSampleTimestampMs).toBe(corrected);
      }

      // Neither an old fix from the original clock nor a pre-switch fix
      // from the corrected clock belongs to B.
      for (const timestamp of [previousFix, corrected - 1]) {
        await phone.onLocations?.({
          data: {
            locations: [
              { coords: { latitude: 25.033, longitude: 121.503, accuracy: 8 }, timestamp },
            ],
          },
        });
        await settle();
      }
      await arriveAt(2, 0);
      await arriveAt(3, 60);
      expect(ctrl.stored.map(({ owner, item }) => [owner, placeOf(item)])).toEqual([
        ["drv-a", "place 1"],
        ["drv-b", "place 2"],
        ["drv-b", "place 3"],
      ]);
      expect(boundary().driverSwitchMinSampleTimestampMs).toBe(corrected);
      expect(rowsOnPhone()).toEqual([]);
    },
  );

  it.each([2, 3])(
    "handles a delayed 401 after another request rotated the token (current generation %i)",
    async (generation) => {
      const { driver } = await startTrip();
      const entered = createDeferred<void>();
      const release = createDeferred<void>();
      const latePath = "/api/driver/shifts";
      server.tokenGeneration = 2;
      server.answerAsync = async (url, authorization, body) => {
        const reply = server.answer(url, authorization, body);
        if (url.endsWith(latePath) && authorization === "Bearer access-1") {
          entered.resolve();
          await release.promise;
        }
        return reply;
      };

      const client = driver.getDriverClient();
      const late = client.get(latePath);
      await entered.promise;
      await client.get(TASKS_PATH);
      expect(server.refreshes).toBe(1);
      server.tokenGeneration = generation;
      release.resolve();
      await expect(late).resolves.toEqual({ items: [] });
      expect(server.refreshes).toBe(generation - 1);
      expect(driver.getProvisionedSession()).toMatchObject(session(generation));
    },
  );

  it("ignores delayed 401 on A's batch POST after switching to B without refreshing B or cross-sending A's row", async () => {
    const ctrl = createMultiDriverController();
    const delayedBatchA = createDeferred<{ status: number; body: string }>();
    const batchAStarted = createDeferred<void>();
    let pausedFirstBatch = false;

    server.answerAsync = async (url, authorization, body) => {
      const requestPath = url.slice(API.length);
      if (requestPath === LOCATION_PATH) {
        if (!pausedFirstBatch) {
          pausedFirstBatch = true;
          batchAStarted.resolve();
          return delayedBatchA.promise;
        }
        return ctrl.handleBatch(authorization, body);
      }
      return (
        ctrl.handleCommon(requestPath, authorization, body) ??
        jsonErr(404, "NOT_FOUND")
      );
    };

    const { driver, heartbeat, queue } = await setupMultiDriver();
    await arriveAt(1);
    await batchAStarted.promise;

    await switchDriver(driver, heartbeat, {
      driverId: "drv-b",
      taskId: "task-b",
      vehicleId: "VEH-b",
      token: "activate-b",
    });

    // Release A's delayed 401 after B is already active.
    delayedBatchA.resolve(jsonErr(401, "DRIVER_DEVICE_SESSION_INVALID"));
    await settle();

    // B sends its own position cleanly.
    await arriveAt(2, 40);

    expect(ctrl.refreshCalls).toEqual([]);
    expect(ctrl.batchCalls.filter((c) => c.status === 403)).toEqual([]);
    expect(ctrl.batchCalls.filter((c) => c.owner === "drv-b").flatMap((c) => c.items.map((i) => i.driverId))).toEqual(["drv-b"]);
    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    expect(driver.getDriverId()).toBe("drv-b");
    expect(driver.getDriverIdentityIssue()).toBeNull();
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(ctrl.stored.map((s) => `${s.owner}:${placeOf(s.item)}`)).toEqual([
      "drv-b:place 2",
    ]);
    expect(detailedRowsOnPhone()).toEqual([
      expect.objectContaining({
        driverId: "drv-a",
        taskId: "task-a",
        place: "place 1",
        status: "pending",
      }),
    ]);

    // Switching back to A flushes A's preserved row cleanly.
    ctrl.setNextRegisterSession(
      makeDriverSession(
        "drv-a",
        "binding-a-2",
        "access-a-relogin-1",
        "refresh-a-relogin-1",
      ),
    );
    await switchDriver(driver, heartbeat, {
      driverId: "drv-a",
      taskId: "task-a",
      vehicleId: "VEH-a",
      token: "activate-a-2",
    });
    await queue.flushDriverLocationQueue();
    await settle();

    expect(ctrl.batchCalls.filter((c) => c.status === 403)).toEqual([]);
    expect(ctrl.stored.map((s) => `${s.owner}:${placeOf(s.item)}`)).toEqual([
      "drv-b:place 2",
      "drv-a:place 1",
    ]);
    expect(detailedRowsOnPhone()).toEqual([]);
  });

  it("ignores delayed refresh 401 for A after switching to B without logging out B", async () => {
    const ctrl = createMultiDriverController();
    const refreshAStarted = createDeferred<void>();
    const delayedRefreshA = createDeferred<{ status: number; body: string }>();
    let pausedRefresh = false;

    server.answerAsync = async (url, authorization, body) => {
      const requestPath = url.slice(API.length);
      if (requestPath === LOCATION_PATH) {
        if (authorization === "Bearer access-a-1") {
          return ctrl.handleBatch(authorization, body, {
            status: 401,
            code: "JWT_INVALID",
          });
        }
        return ctrl.handleBatch(authorization, body);
      }
      if (requestPath === REFRESH_PATH && !pausedRefresh) {
        pausedRefresh = true;
        const { refreshToken } = JSON.parse(body) as { refreshToken: string };
        ctrl.refreshCalls.push({ refreshToken });
        refreshAStarted.resolve();
        return delayedRefreshA.promise;
      }
      return (
        ctrl.handleCommon(requestPath, authorization, body) ??
        jsonErr(404, "NOT_FOUND")
      );
    };

    const { driver, heartbeat } = await setupMultiDriver();
    await arriveAt(1);
    await refreshAStarted.promise;

    await switchDriver(driver, heartbeat, {
      driverId: "drv-b",
      taskId: "task-b",
      vehicleId: "VEH-b",
      token: "activate-b",
    });

    delayedRefreshA.resolve(jsonErr(401, "DRIVER_DEVICE_REFRESH_INVALID"));
    await settle();

    await arriveAt(2, 40);

    expect(ctrl.refreshCalls).toEqual([{ refreshToken: "refresh-a-1" }]);
    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    expect(driver.getDriverId()).toBe("drv-b");
    expect(driver.getDriverIdentityIssue()).toBeNull();
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
    expect(heartbeat.getActiveDriverHeartbeatWorkState()).toBe("on_trip");
    expect(ctrl.stored.map((s) => `${s.owner}:${placeOf(s.item)}`)).toEqual([
      "drv-b:place 2",
    ]);
    expect(detailedRowsOnPhone()).toEqual([
      expect.objectContaining({
        driverId: "drv-a",
        taskId: "task-a",
        place: "place 1",
        status: "pending",
      }),
    ]);
  });

  it("ignores delayed refresh 200 for A after switching to B without overwriting B's session", async () => {
    const ctrl = createMultiDriverController();
    const refreshAStarted = createDeferred<void>();
    const delayedRefreshA = createDeferred<{ status: number; body: string }>();
    let pausedRefresh = false;

    server.answerAsync = async (url, authorization, body) => {
      const requestPath = url.slice(API.length);
      if (requestPath === LOCATION_PATH) {
        if (authorization === "Bearer access-a-1") {
          return ctrl.handleBatch(authorization, body, {
            status: 401,
            code: "JWT_INVALID",
          });
        }
        return ctrl.handleBatch(authorization, body);
      }
      if (requestPath === REFRESH_PATH && !pausedRefresh) {
        pausedRefresh = true;
        const { refreshToken } = JSON.parse(body) as { refreshToken: string };
        ctrl.refreshCalls.push({ refreshToken });
        refreshAStarted.resolve();
        return delayedRefreshA.promise;
      }
      return (
        ctrl.handleCommon(requestPath, authorization, body) ??
        jsonErr(404, "NOT_FOUND")
      );
    };

    const { driver, heartbeat } = await setupMultiDriver();
    await arriveAt(1);
    await refreshAStarted.promise;

    await switchDriver(driver, heartbeat, {
      driverId: "drv-b",
      taskId: "task-b",
      vehicleId: "VEH-b",
      token: "activate-b",
    });

    delayedRefreshA.resolve(
      jsonOk(
        makeDriverSession("drv-a", "binding-a-1", "access-a-2", "refresh-a-2"),
      ),
    );
    await settle();

    await arriveAt(2, 40);

    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    expect(driver.getDriverId()).toBe("drv-b");
    expect(driver.getProvisionedSession()?.accessToken).toBe("access-b-1");
    const persisted = JSON.parse(
      phone.secureStore.get("drts.driver.session") ?? "null",
    ) as { driverId: string; accessToken: string } | null;
    expect(persisted).toMatchObject({
      driverId: "drv-b",
      accessToken: "access-b-1",
    });
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
    expect(ctrl.batchCalls.filter((c) => c.status === 403)).toEqual([]);
    expect(ctrl.stored.map((s) => `${s.owner}:${placeOf(s.item)}`)).toEqual([
      "drv-b:place 2",
    ]);
    expect(detailedRowsOnPhone()).toEqual([
      expect.objectContaining({
        driverId: "drv-a",
        taskId: "task-a",
        place: "place 1",
        status: "pending",
      }),
    ]);
  });

  it("isolates A -> B -> A re-login from stale A batch 401, stale refresh 401, and stale refresh 200", async () => {
    const scenarios = ["batch-401", "refresh-401", "refresh-200"] as const;
    for (const scenario of scenarios) {
      await (await import("../../lib/driver-location-offline-queue")).__resetDriverLocationOfflineQueueForTests();
      vi.resetModules();
      phone.documentsDir = mkdtempSync(path.join(tmpdir(), "drv-relogin-"));
      phone.secureStore.clear();
      phone.secureStore.set("drts.driver.deviceId", "device-001");
      phone.onLocations = undefined;
      phone.onSetItem = undefined;

      try {
        const ctrl = createMultiDriverController();
        const staleStarted = createDeferred<void>();
        const staleRelease = createDeferred<{ status: number; body: string }>();
        let paused = false;

        server.answerAsync = async (url, authorization, body) => {
          const requestPath = url.slice(API.length);
          if (requestPath === LOCATION_PATH) {
            if (scenario === "batch-401" && !paused) {
              paused = true;
              staleStarted.resolve();
              return staleRelease.promise;
            }
            if (authorization === "Bearer access-a-1") {
              return ctrl.handleBatch(authorization, body, {
                status: 401,
                code: "JWT_INVALID",
              });
            }
            return ctrl.handleBatch(authorization, body);
          }
          if (
            requestPath === REFRESH_PATH &&
            scenario !== "batch-401" &&
            !paused
          ) {
            paused = true;
            const { refreshToken } = JSON.parse(body) as { refreshToken: string };
            ctrl.refreshCalls.push({ refreshToken });
            staleStarted.resolve();
            return staleRelease.promise;
          }
          return (
            ctrl.handleCommon(requestPath, authorization, body) ??
            jsonErr(404, "NOT_FOUND")
          );
        };

        const { driver, heartbeat, queue } = await setupMultiDriver();
        await arriveAt(1);
        await staleStarted.promise;

        // A -> B
        ctrl.setNextRegisterSession(
          makeDriverSession("drv-b", "binding-b-1", "access-b-1", "refresh-b-1"),
        );
        await switchDriver(driver, heartbeat, {
          driverId: "drv-b",
          taskId: "task-b",
          vehicleId: "VEH-b",
          token: "activate-b",
        });

        // B -> A (new binding & tokens, same driverId)
        ctrl.setNextRegisterSession(
          makeDriverSession(
            "drv-a",
            "binding-a-2",
            "access-a-relogin-1",
            "refresh-a-relogin-1",
          ),
        );
        await switchDriver(driver, heartbeat, {
          driverId: "drv-a",
          taskId: "task-a-2",
          vehicleId: "VEH-a",
          token: "activate-a-relogin",
        });

        const refreshCountBeforeRelease = ctrl.refreshCalls.length;
        if (scenario === "batch-401") {
          staleRelease.resolve(jsonErr(401, "DRIVER_DEVICE_SESSION_INVALID"));
        } else if (scenario === "refresh-401") {
          staleRelease.resolve(jsonErr(401, "DRIVER_DEVICE_REFRESH_INVALID"));
        } else {
          staleRelease.resolve(
            jsonOk(
              makeDriverSession(
                "drv-a",
                "binding-a-1",
                "access-a-2",
                "refresh-a-2",
              ),
            ),
          );
        }
        await settle();

        expect(driver.isDriverIdentityProvisioned(), scenario).toBe(true);
        expect(driver.getDriverIdentityIssue(), scenario).toBeNull();
        expect(driver.getProvisionedSession()?.bindingId, scenario).toBe(
          "binding-a-2",
        );
        expect(driver.getProvisionedSession()?.accessToken, scenario).toBe(
          "access-a-relogin-1",
        );
        const persisted = JSON.parse(
          phone.secureStore.get("drts.driver.session") ?? "null",
        ) as { bindingId: string; accessToken: string } | null;
        expect(persisted, scenario).toMatchObject({
          bindingId: "binding-a-2",
          accessToken: "access-a-relogin-1",
        });
        expect(ctrl.refreshCalls.length, scenario).toBe(
          refreshCountBeforeRelease,
        );

        await queue.flushDriverLocationQueue();
        await settle();
        expect(ctrl.batchCalls.filter((c) => c.status === 403), scenario).toEqual(
          [],
        );
        expect(ctrl.stored.map((s) => placeOf(s.item)), scenario).toEqual([
          "place 1",
        ]);
        expect(detailedRowsOnPhone(), scenario).toEqual([]);
      } finally {
        rmSync(phone.documentsDir, { recursive: true, force: true });
      }
    }
  });

  it("ignores a second 401 on A's retry after switching to B", async () => {
    const ctrl = createMultiDriverController();
    const retryStarted = createDeferred<void>();
    const delayedRetry401 = createDeferred<{ status: number; body: string }>();

    server.answerAsync = async (url, authorization, body) => {
      const requestPath = url.slice(API.length);
      if (requestPath === LOCATION_PATH) {
        if (authorization === "Bearer access-a-1") {
          return ctrl.handleBatch(authorization, body, {
            status: 401,
            code: "JWT_INVALID",
          });
        }
        if (authorization === "Bearer access-a-2") {
          retryStarted.resolve();
          return delayedRetry401.promise;
        }
        return ctrl.handleBatch(authorization, body);
      }
      return (
        ctrl.handleCommon(requestPath, authorization, body) ??
        jsonErr(404, "NOT_FOUND")
      );
    };

    const { driver, heartbeat } = await setupMultiDriver();
    await arriveAt(1);
    await retryStarted.promise;

    await switchDriver(driver, heartbeat, {
      driverId: "drv-b",
      taskId: "task-b",
      vehicleId: "VEH-b",
      token: "activate-b",
    });

    delayedRetry401.resolve(jsonErr(401, "UNAUTHORIZED"));
    await settle();

    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    expect(driver.getDriverId()).toBe("drv-b");
    expect(driver.getDriverIdentityIssue()).toBeNull();
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
    expect(detailedRowsOnPhone()).toEqual([
      expect.objectContaining({
        driverId: "drv-a",
        place: "place 1",
        status: "pending",
      }),
    ]);
  });

  it("ignores a second 401 on A's retry after A -> B -> A re-login", async () => {
    const ctrl = createMultiDriverController();
    const retryStarted = createDeferred<void>();
    const delayedRetry401 = createDeferred<{ status: number; body: string }>();

    server.answerAsync = async (url, authorization, body) => {
      const requestPath = url.slice(API.length);
      if (requestPath === LOCATION_PATH) {
        if (authorization === "Bearer access-a-1") {
          return ctrl.handleBatch(authorization, body, {
            status: 401,
            code: "JWT_INVALID",
          });
        }
        if (authorization === "Bearer access-a-2") {
          retryStarted.resolve();
          return delayedRetry401.promise;
        }
        return ctrl.handleBatch(authorization, body);
      }
      return (
        ctrl.handleCommon(requestPath, authorization, body) ??
        jsonErr(404, "NOT_FOUND")
      );
    };

    const { driver, heartbeat } = await setupMultiDriver();
    await arriveAt(1);
    await retryStarted.promise;

    ctrl.setNextRegisterSession(
      makeDriverSession("drv-b", "binding-b-1", "access-b-1", "refresh-b-1"),
    );
    await switchDriver(driver, heartbeat, {
      driverId: "drv-b",
      taskId: "task-b",
      vehicleId: "VEH-b",
      token: "activate-b",
    });

    ctrl.setNextRegisterSession(
      makeDriverSession(
        "drv-a",
        "binding-a-2",
        "access-a-relogin-1",
        "refresh-a-relogin-1",
      ),
    );
    await switchDriver(driver, heartbeat, {
      driverId: "drv-a",
      taskId: "task-a-2",
      vehicleId: "VEH-a",
      token: "activate-a-relogin",
    });

    delayedRetry401.resolve(jsonErr(401, "UNAUTHORIZED"));
    await settle();

    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    expect(driver.getDriverIdentityIssue()).toBeNull();
    expect(driver.getProvisionedSession()?.bindingId).toBe("binding-a-2");
    expect(driver.getProvisionedSession()?.accessToken).toBe(
      "access-a-relogin-1",
    );
  });

  it("keeps a delayed sign-out delete from restoring A or clearing B during foreground hydration", async () => {
    const ctrl = createMultiDriverController();
    server.answerAsync = async (url, authorization, body) =>
      ctrl.handleCommon(url.slice(API.length), authorization, body) ??
      jsonErr(404, "NOT_FOUND");
    const { driver, heartbeat } = await setupMultiDriver();
    const entered = createDeferred<void>();
    const allowDelete = createDeferred<void>();
    const cleared = vi.fn(() => driver.isDriverIdentityProvisioned());
    const unregister = driver.registerProtectedCacheClearHandler(() => {
      cleared();
    });
    const remove = driver.driverStorage.deleteItemAsync;
    const deletion = vi
      .spyOn(driver.driverStorage, "deleteItemAsync")
      .mockImplementationOnce(async (key) => {
        entered.resolve();
        await allowDelete.promise;
        await remove(key);
        await driver.initializeDriverIdentity();
      });
    const logout = driver.clearDriverProvisioning();
    try {
      await entered.promise;
      expect(driver.isDriverIdentityProvisioned()).toBe(false);
      expect(await driver.activateDriverDevice("activate-b")).toBe("activated");
      await heartbeat.syncDriverLocationHeartbeat({
        taskId: "task-b",
        driverId: "drv-b",
        vehicleId: "VEH-b",
        status: "on_trip",
      });
    } finally {
      allowDelete.resolve();
      await logout;
      unregister();
      deletion.mockRestore();
    }
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(cleared).toHaveReturnedWith(false);
    expect(driver.getDriverId()).toBe("drv-b");
    expect(heartbeat.getActiveDriverHeartbeatTaskId()).toBe("task-b");
    const stored = JSON.parse(phone.secureStore.get("drts.driver.session")!);
    expect(stored).toMatchObject({
      driverId: "drv-b",
      accessToken: "access-b-1",
    });
  });

  async function checkLateRefreshWrite(overlap: string) {
    const ctrl = createMultiDriverController();
    const writePaused = createDeferred<void>();
    const releaseWrite = createDeferred<void>();
    let pausedWrite = false;

    phone.onSetItem = async (key, value, commit) => {
      if (
        !pausedWrite &&
        key === "drts.driver.session" &&
        value.includes("access-a-2")
      ) {
        pausedWrite = true;
        writePaused.resolve();
        await releaseWrite.promise;
        commit();
        if (overlap === "foreground") {
          // A screen mounts before the native write promise resolves.
          await driver.initializeDriverIdentity();
        }
        return;
      }
      commit();
    };

    server.answerAsync = async (url, authorization, body) => {
      const requestPath = url.slice(API.length);
      if (requestPath === LOCATION_PATH) {
        if (authorization === "Bearer access-a-1") {
          return ctrl.handleBatch(authorization, body, {
            status: 401,
            code: "JWT_INVALID",
          });
        }
        return ctrl.handleBatch(authorization, body);
      }
      return (
        ctrl.handleCommon(requestPath, authorization, body) ??
        jsonErr(404, "NOT_FOUND")
      );
    };

    const { driver, heartbeat } = await setupMultiDriver();
    await arriveAt(1);
    await writePaused.promise;

    await switchDriver(driver, heartbeat, {
      driverId: "drv-b",
      taskId: "task-b",
      vehicleId: "VEH-b",
      token: "activate-b",
    });

    // Release A's stale storage write after B has committed.
    if (overlap === "logout during repair") {
      phone.onSetItem = async (key, value, commit) => {
        if (key === "drts.driver.session" && value.includes("access-b-1")) {
          await driver.clearDriverProvisioning();
        }
        commit();
      };
    }
    releaseWrite.resolve();
    await settle();

    if (overlap === "logout during repair") {
      expect(driver.isDriverIdentityProvisioned()).toBe(false);
      expect(phone.secureStore.has("drts.driver.session")).toBe(false);
      vi.resetModules();
      const restartedDriver = await import("@/lib/api-client");
      await restartedDriver.initializeDriverIdentity();
      expect(restartedDriver.isDriverIdentityProvisioned()).toBe(false);
      return;
    }

    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    expect(driver.getDriverId()).toBe("drv-b");
    expect(driver.getProvisionedSession()?.accessToken).toBe("access-b-1");
    const persisted = JSON.parse(
      phone.secureStore.get("drts.driver.session") ?? "null",
    ) as { driverId: string; accessToken: string } | null;
    expect(persisted).toMatchObject({
      driverId: "drv-b",
      accessToken: "access-b-1",
    });

    // Simulated cold restart must still load B.
    vi.resetModules();
    const restartedDriver = await import("@/lib/api-client");
    await restartedDriver.initializeDriverIdentity();
    expect(restartedDriver.getDriverId()).toBe("drv-b");
    expect(restartedDriver.getProvisionedSession()?.accessToken).toBe(
      "access-b-1",
    );

    await arriveAt(2, 40);
    expect(ctrl.stored.map((s) => `${s.owner}:${placeOf(s.item)}`)).toEqual([
      "drv-b:place 2",
    ]);
  }

  it.each(["none", "foreground", "logout during repair"])(
    "keeps B's session or logout intact when A's refresh write finishes late (overlap: %s)",
    checkLateRefreshWrite,
  );

  it("does not share A's in-flight refresh with B and prevents A's finally from clearing B's refresh", async () => {
    const ctrl = createMultiDriverController();
    const refreshAStarted = createDeferred<void>();
    const releaseRefreshA = createDeferred<{ status: number; body: string }>();
    const refreshBStarted = createDeferred<void>();
    const releaseRefreshB = createDeferred<{ status: number; body: string }>();

    server.answerAsync = async (url, authorization, body) => {
      const requestPath = url.slice(API.length);
      if (requestPath === TASKS_PATH && authorization === "Bearer access-b-1") {
        return jsonErr(401, "JWT_INVALID");
      }
      if (requestPath === REFRESH_PATH) {
        const { refreshToken } = JSON.parse(body) as { refreshToken: string };
        ctrl.refreshCalls.push({ refreshToken });
        if (refreshToken === "refresh-a-1") {
          refreshAStarted.resolve();
          return releaseRefreshA.promise;
        }
        if (refreshToken === "refresh-b-1") {
          refreshBStarted.resolve();
          return releaseRefreshB.promise;
        }
      }
      return (
        ctrl.handleCommon(requestPath, authorization, body) ??
        jsonErr(404, "NOT_FOUND")
      );
    };

    const { driver, heartbeat } = await setupMultiDriver();
    const aRefresh = driver
      .refreshDriverSessionSingleFlight()
      .catch((error: unknown) => error);
    await refreshAStarted.promise;

    await switchDriver(driver, heartbeat, {
      driverId: "drv-b",
      taskId: "task-b",
      vehicleId: "VEH-b",
      token: "activate-b",
    });

    // B's two concurrent 401 requests must start B's own single-flight refresh.
    const bReq1 = driver.getDriverClient().get(TASKS_PATH);
    const bReq2 = driver.getDriverClient().get(TASKS_PATH);
    await refreshBStarted.promise;

    // Resolve A's stale refresh so A's finally executes while B's refresh is still active.
    releaseRefreshA.resolve(
      jsonOk(
        makeDriverSession("drv-a", "binding-a-1", "access-a-2", "refresh-a-2"),
      ),
    );
    await aRefresh;
    await settle();

    // A 3rd concurrent B request MUST join B's active refresh, not trigger a 2nd B refresh.
    const bReq3 = driver.getDriverClient().get(TASKS_PATH);
    await settle();

    releaseRefreshB.resolve(
      jsonOk(
        makeDriverSession("drv-b", "binding-b-1", "access-b-2", "refresh-b-2"),
      ),
    );

    const [r1, r2, r3] = await Promise.all([bReq1, bReq2, bReq3]);
    expect([r1, r2, r3]).toEqual([
      { owner: "drv-b", items: [] },
      { owner: "drv-b", items: [] },
      { owner: "drv-b", items: [] },
    ]);
    expect(ctrl.refreshCalls).toEqual([
      { refreshToken: "refresh-a-1" },
      { refreshToken: "refresh-b-1" },
    ]);
    expect(driver.getDriverId()).toBe("drv-b");
    expect(driver.getProvisionedSession()?.accessToken).toBe("access-b-2");
  });

  it("guards recoverDriverSessionFromApiError and revokeDriverDeviceBinding finally against stale callers", async () => {
    const ctrl = createMultiDriverController();
    const revokeAStarted = createDeferred<void>();
    const releaseRevokeA = createDeferred<{ status: number; body: string }>();
    const tasksAStarted = createDeferred<void>();
    const releaseTasksA = createDeferred<{ status: number; body: string }>();

    server.answerAsync = async (url, authorization, body) => {
      const requestPath = url.slice(API.length);
      if (requestPath === TASKS_PATH && authorization === "Bearer access-a-1") {
        tasksAStarted.resolve();
        return releaseTasksA.promise;
      }
      if (requestPath === REVOKE_PATH) {
        revokeAStarted.resolve();
        return releaseRevokeA.promise;
      }
      if (requestPath === LOCATION_PATH) {
        return ctrl.handleBatch(authorization, body);
      }
      return (
        ctrl.handleCommon(requestPath, authorization, body) ??
        jsonErr(404, "NOT_FOUND")
      );
    };

    const { driver, heartbeat } = await setupMultiDriver();
    // Start an in-flight A request whose delayed 401 resolves after B signs in.
    const staleTaskA = driver
      .getDriverClient()
      .get(TASKS_PATH)
      .catch((error: unknown) => error);
    await tasksAStarted.promise;

    // Start A's remote revoke whose finally resolves after B signs in.
    const staleRevoke = driver.revokeDriverDeviceBinding();
    await revokeAStarted.promise;

    // Complete local switch to B while A's remote revoke HTTP call is still in flight.
    await driver.clearDriverProvisioning();
    await driver.activateDriverDevice("activate-b");
    await heartbeat.syncDriverLocationHeartbeat({
      taskId: "task-b",
      driverId: "drv-b",
      vehicleId: "VEH-b",
      status: "on_trip",
    });
    await settle();

    // Release A's delayed 401 to capture the tagged stale error from A.
    releaseTasksA.resolve(jsonErr(401, "UNAUTHORIZED"));
    const staleErrorA = await staleTaskA;

    // Release A's remote revoke so its finally executes after B is active.
    releaseRevokeA.resolve(jsonOk({ revoked: true }));
    await staleRevoke;
    await settle();

    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    expect(driver.getDriverId()).toBe("drv-b");

    // Passing A's tagged 401 error to recoverDriverSessionFromApiError must NOT log out B.
    const recovered = await driver.recoverDriverSessionFromApiError(staleErrorA);
    expect(recovered).toBe(false);
    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    expect(driver.getDriverId()).toBe("drv-b");
    expect(driver.getDriverIdentityIssue()).toBeNull();
  });

  it("preserves same-generation single refresh, second 401 logout, and 403 non-logout controls", async () => {
    const ctrl = createMultiDriverController();
    let mode: "refresh-ok" | "second-401" | "forbidden-403" = "refresh-ok";

    server.answerAsync = async (url, authorization, body) => {
      const requestPath = url.slice(API.length);
      if (requestPath === LOCATION_PATH) {
        if (mode === "refresh-ok" && authorization === "Bearer access-a-1") {
          return ctrl.handleBatch(authorization, body, {
            status: 401,
            code: "JWT_INVALID",
          });
        }
        if (mode === "second-401") {
          return ctrl.handleBatch(authorization, body, {
            status: 401,
            code: "UNAUTHORIZED",
          });
        }
        return ctrl.handleBatch(authorization, body);
      }
      if (requestPath === TASKS_PATH && mode === "forbidden-403") {
        return jsonErr(403, "DRIVER_AUTH_SUSPENDED");
      }
      return (
        ctrl.handleCommon(requestPath, authorization, body) ??
        jsonErr(404, "NOT_FOUND")
      );
    };

    const { driver, heartbeat } = await setupMultiDriver();

    // Control 1: same driver 401 -> single refresh -> single retry -> acked.
    await arriveAt(1);
    expect(ctrl.refreshCalls).toEqual([{ refreshToken: "refresh-a-1" }]);
    expect(driver.isDriverIdentityProvisioned()).toBe(true);
    expect(driver.getProvisionedSession()?.accessToken).toBe("access-a-2");
    expect(ctrl.stored.map((s) => `${s.owner}:${placeOf(s.item)}`)).toEqual([
      "drv-a:place 1",
    ]);
    expect(detailedRowsOnPhone()).toEqual([]);

    // Control 2: same driver 403 -> 0 refreshes, stays provisioned.
    mode = "forbidden-403";
    await expect(driver.getDriverClient().get(TASKS_PATH)).rejects.toThrow(
      "API error 403",
    );
    expect(ctrl.refreshCalls).toHaveLength(1);
    expect(driver.isDriverIdentityProvisioned()).toBe(true);

    // Control 3: same driver second 401 -> clears A, leaves unsent row in SQLite.
    mode = "second-401";
    const fresh = makeDriverSession(
      "drv-a",
      "binding-a-1",
      "access-a-1",
      "refresh-a-1",
    );
    phone.secureStore.set("drts.driver.session", JSON.stringify(fresh));
    await driver.clearDriverProvisioning();
    phone.secureStore.set("drts.driver.session", JSON.stringify(fresh));
    await driver.initializeDriverIdentity();
    const resynced = await heartbeat.syncDriverLocationHeartbeat({
      taskId: "task-a",
      driverId: "drv-a",
      vehicleId: "VEH-a",
      status: "on_trip",
    });
    expect(resynced.status).toBe("active");
    await arriveAt(2, 40);

    expect(driver.isDriverIdentityProvisioned()).toBe(false);
    expect(driver.getDriverIdentityIssue()).toBeTruthy();
    expect(detailedRowsOnPhone()).toEqual([
      expect.objectContaining({
        driverId: "drv-a",
        place: "place 2",
      }),
    ]);
  });
});
