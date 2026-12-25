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
    phone.secureStore.set(key, value);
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
    getLastKnownPositionAsync: async () => null,
    getCurrentPositionAsync: async () => null,
    watchPositionAsync: async () => ({ remove: () => undefined }),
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
  refreshes = 0;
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
      if (refreshToken !== `refresh-${this.tokenGeneration - 1}`) {
        return this.error(401, "DRIVER_DEVICE_REUSE_DETECTED");
      }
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
    const answer = server.answer(url, authorization, body);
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

/** The driver reaches a place; without `seconds` 40 s after the last one. */
async function arriveAt(place: number, seconds = 40) {
  vi.setSystemTime(Date.now() + seconds * 1000);
  const location: Location = {
    coords: {
      latitude: 25.033,
      longitude: 121.5 + place * 0.003,
      accuracy: 8,
    },
    timestamp: Date.now(),
  };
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
  phone.onLocations = undefined;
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
    const browserFetch = answered();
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
