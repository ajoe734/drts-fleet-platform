import { readFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type RequestListener,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDriverBearerClient,
  createPublicClient,
} from "@drts/api-client";
import type {
  DriverTaskRecord,
  OwnedOrderRecord,
  PlatformPresenceSummary,
  UnifiedDriverTaskListResponse,
} from "@drts/contracts";
import {
  buildDriverTripNavigationModel,
  openDriverNavigation,
} from "../../../apps/driver-app/lib/driver-navigation";

interface RecordedEvent {
  seq: number;
  at: string;
  scenario: string;
  caller: string;
  method: string;
  host: string;
  path: string;
  status: number | null;
  query?: Record<string, string>;
  note?: Record<string, unknown>;
}

interface MarkerAnalysis {
  method: "accessibility_tree" | "screenshot_pin_analysis" | "not_observed";
  pickupFound: boolean;
  dropoffFound: boolean;
  passed: boolean;
  screenshotAnalysis?: {
    skipped?: boolean;
    reason?: string;
    pickupFound?: boolean;
    dropoffFound?: boolean;
    passed?: boolean;
  } | null;
}

interface AppleNavProbeResult {
  openedApp: string | null;
  url: string | null;
  latitude: number | null;
  longitude: number | null;
  dirflg: string | null;
  source: string;
}

interface ScenarioCheck {
  scenario: string;
  acceptance: string;
  passed: boolean;
  problems: string[];
  sequence: Record<string, number | null>;
}

interface Receipt {
  schemaVersion: number;
  task: string;
  parentTask: string;
  baselineOriginDevSha: string;
  environment: string;
  variant: string;
  signing: { signed: boolean; appleCertificate: boolean; easBuild: boolean };
  markers: MarkerAnalysis;
  notVerified: {
    physicalDevice: string;
    releaseSigning: string;
    realGoogleMapsKey: string;
    googleMapsTiles: string;
    androidNoMapCoordinateNavigation: string;
  };
  scenarios: Array<{
    scenario: string;
    screen: string;
    server: string;
    problems: string[];
    passed: boolean;
  }>;
  passed: boolean;
}

interface LocalServiceInstance {
  events: RecordedEvent[];
  handlePublic: RequestListener;
  handleControl: RequestListener;
}

interface LocalServiceModule {
  TASK_ID: string;
  PARENT_TASK_ID: string;
  BASELINE_ORIGIN_DEV_SHA: string;
  BUILD_VARIANTS: readonly string[];
  HOSTS: { api: string; googleNav: string };
  API_HOSTS: readonly string[];
  POST_BUILD_HOSTS: readonly string[];
  REFUSED_HOSTS: readonly string[];
  SIM_DRIVER: {
    driverId: string;
    vehicleId: string;
    registrationContact: string;
    registrationCode: string;
    bindingId: string;
  };
  FIXTURES: {
    withCoords: {
      taskId: string;
      orderId: string;
      orderNo: string;
      pickup: { address: string; lat: number; lng: number };
      dropoff: { address: string; lat: number; lng: number };
    };
    missingCoords: {
      taskId: string;
      orderId: string;
      orderNo: string;
      pickup: { address: string; lat: number | null; lng: number | null };
      dropoff: { address: string; lat: number | null; lng: number | null };
    };
  };
  SCENARIOS: Record<string, { acceptance: string }>;
  analyzeMarkers(input: {
    hierarchy?: unknown;
    screenshotBuffer?: Buffer | null;
    events?: RecordedEvent[];
    minPinPixels?: number;
    minPinDimensionPx?: number;
    minSeparationPx?: number;
  }): MarkerAnalysis;
  parseAppleNavigationProbe(input?: {
    streamText?: string;
    logText?: string;
    hierarchyText?: string;
    mapsContainer?: string;
  }): AppleNavProbeResult;
  createLocalService(options?: {
    now?: () => Date;
    waitMs?: number;
  }): LocalServiceInstance;
  checkScenario(
    name: string,
    events: RecordedEvent[],
    options?: { build?: Record<string, unknown>; markers?: MarkerAnalysis | null },
  ): ScenarioCheck;
  buildReceipt(input: {
    build: Record<string, unknown>;
    ui?: Record<string, string>;
    events?: RecordedEvent[];
    markers?: MarkerAnalysis | null;
  }): Receipt;
}

const ROOT = path.resolve(__dirname, "../../..");
const readRepo = (relPath: string) =>
  readFileSync(path.join(ROOT, relPath), "utf8");

const localService = (await import(
  "../../e2e/driver-native-ios-map/local-service.mjs" as string
)) as LocalServiceModule;

const {
  BASELINE_ORIGIN_DEV_SHA,
  FIXTURES,
  HOSTS,
  PARENT_TASK_ID,
  POST_BUILD_HOSTS,
  REFUSED_HOSTS,
  SCENARIOS,
  SIM_DRIVER,
  TASK_ID,
  analyzeMarkers,
  buildReceipt,
  checkScenario,
  createLocalService,
  parseAppleNavigationProbe,
} = localService;

let servers: Server[] = [];
let publicPort = 0;
let controlPort = 0;
let service: LocalServiceInstance;

async function startServer(handler: RequestListener): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return (server.address() as AddressInfo).port;
}

function sendRaw(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    hostHeader?: string;
  } = {},
): Promise<{ status: number; text: string }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: publicPort,
        method: options.method ?? "GET",
        path: `${target.pathname}${target.search}`,
        headers: {
          ...options.headers,
          Host: options.hostHeader ?? target.host,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

async function control(
  actionPath: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const init: RequestInit = body
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    : { method: "GET" };
  const res = await fetch(`http://127.0.0.1:${controlPort}${actionPath}`, init);
  expect(res.status).toBe(200);
  return res.json();
}

/** Route global fetch calls for HOSTS.api / HOSTS.googleNav to the local listener. */
function makeRoutedFetch(): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const target = new URL(url);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headers[key] = value;
      });
    }
    const rawBody =
      typeof init?.body === "string" ? init.body : undefined;
    const reply = await sendRaw(url, {
      method: init?.method ?? "GET",
      headers,
      ...(rawBody !== undefined ? { body: rawBody } : {}),
      hostHeader: target.hostname,
    });
    return new Response(reply.text, {
      status: reply.status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  };
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

function makeTestPng(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number, number],
): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = width * 4 + 1;
  const raw = Buffer.alloc(height * rowSize);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowSize] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = paint(x, y);
      const offset = y * rowSize + 1 + x * 4;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
      raw[offset + 3] = a;
    }
  }
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function passedUi(): Record<string, string> {
  return Object.fromEntries(Object.keys(SCENARIOS).map((name) => [name, "passed"]));
}

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  servers = [];
  service = createLocalService({ waitMs: 500 });
  publicPort = await startServer(service.handlePublic);
  controlPort = await startServer(service.handleControl);
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  servers = [];
});

async function runFullHappyPath(): Promise<{
  sessionToken: string;
  withCoordsOrder: OwnedOrderRecord;
  missingCoordsOrder: OwnedOrderRecord;
}> {
  const routedFetch = makeRoutedFetch();
  const baseUrl = `https://${HOSTS.api}`;

  // 1. Register and open trip
  await control("/scenario/driver_register_and_open_trip");
  globalThis.fetch = routedFetch;
  const pub = createPublicClient(baseUrl);
  const session = await pub.registerDriverDevice({
    registrationCode: SIM_DRIVER.registrationCode,
    registrationContact: SIM_DRIVER.registrationContact,
    deviceId: "sim-device-test-1",
    deviceLabel: "iPhone Simulator",
  });
  expect(session.driverId).toBe(SIM_DRIVER.driverId);
  expect(session.tokenType).toBe("Bearer");

  const authed = createDriverBearerClient(baseUrl, session.accessToken);
  const settings = await authed.getDriverSettings(SIM_DRIVER.driverId);
  expect(settings).toMatchObject({
    driverId: SIM_DRIVER.driverId,
    language: "zh-TW",
    notificationsEnabled: true,
    autoAcceptEnabled: false,
    maxAcceptRadius: null,
    preferredAreas: [],
  });
  const flags = await authed.getFeatureFlags();
  expect(flags.flags.length).toBeGreaterThan(0);
  expect(await authed.isFeatureEnabled("driver-app.shift")).toBe(false);
  expect(await authed.getIdentityContext()).toMatchObject({
    actorType: "driver_user",
    actorId: SIM_DRIVER.driverId,
    realm: "driver",
  });
  const presence: PlatformPresenceSummary = await authed.getPlatformPresence();
  expect(presence.driverId).toBe(SIM_DRIVER.driverId);
  const tasks = await authed.listDriverTasksWithMeta();
  expect(tasks.items[0]?.taskId).toBe(FIXTURES.withCoords.taskId);
  const views: UnifiedDriverTaskListResponse =
    await authed.listUnifiedDriverTasksWithMeta();
  expect(views.items[0]?.taskId).toBe(FIXTURES.withCoords.taskId);
  const withCoordsOrder = await authed.getDriverTaskOrder(
    FIXTURES.withCoords.taskId,
  );
  expect(withCoordsOrder.pickup.lat).toBe(FIXTURES.withCoords.pickup.lat);
  expect(withCoordsOrder.dropoff.lng).toBe(FIXTURES.withCoords.dropoff.lng);
  globalThis.fetch = originalFetch;

  // 2. Trip map with coordinates
  await control("/scenario/trip_map_with_coordinates");
  globalThis.fetch = routedFetch;
  await authed.getDriverTaskOrder(FIXTURES.withCoords.taskId);
  globalThis.fetch = originalFetch;

  // 3. Google navigation
  await control("/scenario/navigation_google_maps");
  await control("/mark/tap_google_nav");
  const model = buildDriverTripNavigationModel({
    task: tasks.items[0]!,
    order: withCoordsOrder,
  });
  const googleUrls: string[] = [];
  await openDriverNavigation({
    stop: model.stops.pickup,
    provider: "google",
    platform: "ios",
    linking: {
      canOpenURL: async () => false, // simulator lacks Google Maps app
      openURL: async (url) => {
        googleUrls.push(url);
        const reply = await sendRaw(url, { hostHeader: HOSTS.googleNav });
        expect(reply.status).toBe(200);
        expect(reply.text).toContain("25.033964,121.564468");
      },
    },
  });
  expect(googleUrls).toEqual([
    "https://www.google.com/maps/dir/?api=1&destination=25.033964%2C121.564468&travelmode=driving",
  ]);

  // 4. Apple navigation
  await control("/scenario/navigation_apple_maps");
  await control("/mark/tap_apple_nav");
  const appleUrls: string[] = [];
  await openDriverNavigation({
    stop: model.stops.dropoff,
    provider: "system",
    platform: "ios",
    linking: {
      openURL: async (url) => {
        appleUrls.push(url);
      },
    },
  });
  expect(appleUrls).toEqual([
    "http://maps.apple.com/?daddr=25.047924,121.517081&dirflg=d",
  ]);
  await control("/observe/apple_nav", {
    openedApp: "com.apple.Maps",
    url: appleUrls[0],
    latitude: FIXTURES.withCoords.dropoff.lat,
    longitude: FIXTURES.withCoords.dropoff.lng,
    dirflg: "d",
    source: "url_daddr",
  });

  // 5. Missing coordinates + single depart action
  await control("/scenario/trip_missing_coordinates_and_action");
  globalThis.fetch = routedFetch;
  const missingTasks = await authed.listDriverTasksWithMeta();
  expect(missingTasks.items[0]?.taskId).toBe(FIXTURES.missingCoords.taskId);
  const missingCoordsOrder = await authed.getDriverTaskOrder(
    FIXTURES.missingCoords.taskId,
  );
  globalThis.fetch = originalFetch;

  await control("/mark/tap_trip_action");
  globalThis.fetch = routedFetch;
  const departed: DriverTaskRecord = await authed.departTask(
    FIXTURES.missingCoords.taskId,
    { departedAt: "2026-12-25T00:05:00.000Z" },
  );
  expect(departed.status).toBe("enroute_pickup");
  const refreshed = await authed.listDriverTasksWithMeta();
  expect(refreshed.items[0]?.status).toBe("enroute_pickup");
  const hb = await authed.recordDriverLocationBatch({
    items: [
      {
        eventId: "sim-device-test-1:1",
        sequenceNo: 1,
        deviceId: "sim-device-test-1",
        driverId: SIM_DRIVER.driverId,
        vehicleId: SIM_DRIVER.vehicleId,
        taskId: FIXTURES.missingCoords.taskId,
        recordedAt: "2026-12-25T00:05:01.000Z",
        lat: 25.0375,
        lng: 121.5637,
        accuracyM: 5,
        workState: "enroute",
        appState: "foreground",
        transportMode: "foreground",
        networkType: "unknown",
      },
    ],
  });
  expect(hb.items[0]?.accepted).toBe(true);
  globalThis.fetch = originalFetch;

  return {
    sessionToken: session.accessToken,
    withCoordsOrder,
    missingCoordsOrder,
  };
}

describe("driver native iOS map local-service contracts", () => {
  it("rejects unauthenticated reads and invalid registration credentials", async () => {
    const unauth = await sendRaw(`https://${HOSTS.api}/api/driver/tasks`);
    expect(unauth.status).toBe(401);

    const badReg = await sendRaw(
      `https://${HOSTS.api}/api/auth/driver/device/register`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          registrationCode: "000000",
          registrationContact: SIM_DRIVER.registrationContact,
          deviceId: "sim-device-bad",
        }),
      },
    );
    expect(badReg.status).toBe(401);
  });

  it("enforces duplicate depart rejection (409) and redacts secrets from recorded events", async () => {
    const { sessionToken } = await runFullHappyPath();
    globalThis.fetch = makeRoutedFetch();
    const authed = createDriverBearerClient(`https://${HOSTS.api}`, sessionToken);
    await expect(
      authed.departTask(FIXTURES.missingCoords.taskId, {
        departedAt: "2026-12-25T00:05:02.000Z",
      }),
    ).rejects.toThrow();
    globalThis.fetch = originalFetch;

    const serialized = JSON.stringify(service.events);
    expect(serialized).not.toContain(sessionToken);
    expect(serialized).not.toContain(SIM_DRIVER.registrationCode);
    expect(serialized).not.toContain(SIM_DRIVER.registrationContact);
  });

  it("models missing coordinates as non-navigable using real driver-navigation.ts", async () => {
    const { missingCoordsOrder } = await runFullHappyPath();
    const model = buildDriverTripNavigationModel({
      task: null,
      order: missingCoordsOrder,
    });
    expect(model.hasNavigableRoute).toBe(false);
    expect(model.stops.pickup.coordinate).toBeNull();
    expect(model.stops.dropoff.coordinate).toBeNull();

    const result = await openDriverNavigation({
      stop: model.stops.pickup,
      provider: "google",
      platform: "ios",
      linking: { openURL: async () => undefined },
    });
    expect(result.status).toBe("missing_coordinates");
  });

  it("forbids reading another driver's settings (403)", async () => {
    const { sessionToken } = await runFullHappyPath();
    const other = await sendRaw(
      `https://${HOSTS.api}/api/driver-settings/other-driver`,
      {
        headers: { Authorization: `Bearer ${sessionToken}` },
      },
    );
    expect(other.status).toBe(403);
  });
});

describe("marker analysis", () => {
  it("passes via accessibility tree when both markers are exposed", () => {
    const hierarchy = {
      attributes: { bounds: "[0,0][100,100]" },
      children: [
        { attributes: { accessibilityText: "停靠點地圖", bounds: "[0,10][100,60]" } },
        { attributes: { accessibilityText: "1. 上車點" } },
        { attributes: { accessibilityText: "2. 下車點" } },
      ],
    };
    const result = analyzeMarkers({ hierarchy });
    expect(result.method).toBe("accessibility_tree");
    expect(result.passed).toBe(true);
    expect(result.pickupFound).toBe(true);
    expect(result.dropoffFound).toBe(true);
  });

  it("falls back to screenshot pin cluster analysis when markers are absent from accessibility tree", () => {
    const hierarchy = {
      attributes: { bounds: "[0,0][120,120]" },
      children: [
        { attributes: { accessibilityText: "停靠點地圖", bounds: "[10,10][110,110]" } },
      ],
    };
    const pngWithPins = makeTestPng(120, 120, (x, y) => {
      if (x >= 25 && x < 35 && y >= 30 && y < 40) return [15, 123, 90, 255]; // pickup green
      if (x >= 80 && x < 90 && y >= 70 && y < 80) return [180, 35, 24, 255]; // dropoff red
      return [240, 240, 235, 255];
    });
    const result = analyzeMarkers({ hierarchy, screenshotBuffer: pngWithPins });
    expect(result.method).toBe("screenshot_pin_analysis");
    expect(result.passed).toBe(true);
  });

  it("ignores Apple Maps pastel park green when no pickup or dropoff pins exist", () => {
    const hierarchy = {
      attributes: { bounds: "[0,0][120,120]" },
      children: [
        { attributes: { accessibilityText: "停靠點地圖", bounds: "[10,10][110,110]" } },
      ],
    };
    const parkOnlyPng = makeTestPng(120, 120, () => [175, 226, 140, 255]);
    const result = analyzeMarkers({ hierarchy, screenshotBuffer: parkOnlyPng });
    expect(result.method).toBe("not_observed");
    expect(result.pickupFound).toBe(false);
    expect(result.dropoffFound).toBe(false);
    expect(result.passed).toBe(false);
  });

  it("fails strictly when MapView exists but neither accessibility tree nor screenshot shows pins", () => {
    const hierarchy = {
      attributes: { bounds: "[0,0][100,100]" },
      children: [
        { attributes: { accessibilityText: "停靠點地圖", bounds: "[0,10][100,90]" } },
      ],
    };
    const blankPng = makeTestPng(100, 100, () => [242, 242, 242, 255]);
    const result = analyzeMarkers({ hierarchy, screenshotBuffer: blankPng });
    expect(result.method).toBe("not_observed");
    expect(result.passed).toBe(false);
  });

  it("F2 regression: rejects screenshot fallback when hierarchy is missing (never scans full screen)", () => {
    const uiWithHugeGreenAndRed = makeTestPng(120, 120, (x, y) => {
      if (x >= 10 && x < 40 && y >= 10 && y < 40) return [15, 123, 90, 255];
      if (x >= 70 && x < 100 && y >= 70 && y < 100) return [180, 35, 24, 255];
      return [242, 242, 242, 255];
    });
    const result = analyzeMarkers({
      hierarchy: null,
      screenshotBuffer: uiWithHugeGreenAndRed,
    });
    expect(result.method).toBe("not_observed");
    expect(result.passed).toBe(false);
    expect(result.screenshotAnalysis?.skipped).toBe(true);
    expect(result.screenshotAnalysis?.reason).toBe("missing_hierarchy");
  });

  it("F2 regression: rejects screenshot fallback when hierarchy has no 停靠點地圖 node", () => {
    const hierarchyWithoutMap = {
      attributes: { bounds: "[0,0][120,120]" },
      children: [
        { attributes: { accessibilityText: "1. 上車點: 缺少座標", bounds: "[10,10][50,30]" } },
        { attributes: { accessibilityText: "2. 下車點: 缺少座標", bounds: "[60,10][110,30]" } },
      ],
    };
    const uiWithHugeGreenAndRed = makeTestPng(120, 120, (x, y) => {
      if (x >= 10 && x < 40 && y >= 10 && y < 40) return [15, 123, 90, 255];
      if (x >= 70 && x < 100 && y >= 70 && y < 100) return [180, 35, 24, 255];
      return [242, 242, 242, 255];
    });
    const result = analyzeMarkers({
      hierarchy: hierarchyWithoutMap,
      screenshotBuffer: uiWithHugeGreenAndRed,
    });
    expect(result.method).toBe("not_observed");
    expect(result.passed).toBe(false);
    expect(result.screenshotAnalysis?.skipped).toBe(true);
    expect(result.screenshotAnalysis?.reason).toBe("missing_map_node");
  });

  it("F2 regression: rejects fallback pinRow labels when 停靠點地圖 node is absent", () => {
    const fallbackPinRowHierarchy = {
      attributes: { bounds: "[0,0][120,120]" },
      children: [
        { attributes: { accessibilityText: "1. 上車點" } },
        { attributes: { accessibilityText: "2. 下車點" } },
      ],
    };
    const result = analyzeMarkers({ hierarchy: fallbackPinRowHierarchy });
    expect(result.method).toBe("not_observed");
    expect(result.passed).toBe(false);
  });

  it("F2 regression: rejects Google-logo-sized colored glyphs when map pins are absent at 3x Retina scale", () => {
    // Mirrors run 51721732472 Google screenshot geometry: root [0,0][120,120] scaled 3x to 360x360.
    // Google logo 'l' green bar is 5x36 (~180 px), 'o'/'e' red letters are 25x25 (~300-362 px each).
    const hierarchy = {
      attributes: { bounds: "[0,0][120,120]" },
      children: [
        { attributes: { accessibilityText: "停靠點地圖", bounds: "[10,10][110,110]" } },
      ],
    };
    const googleLogoOnlyPng = makeTestPng(360, 360, (x, y) => {
      // Green 'l' glyph (5x36)
      if (x >= 120 && x < 125 && y >= 260 && y < 296) return [15, 123, 90, 255];
      // Three separated red glyphs (25x25 each; >900 total pixels if summed, but each cluster is only 625 px and 25 px wide < 30 px)
      if (x >= 40 && x < 65 && y >= 270 && y < 295) return [219, 68, 55, 255];
      if (x >= 72 && x < 97 && y >= 270 && y < 295) return [219, 68, 55, 255];
      if (x >= 132 && x < 157 && y >= 270 && y < 295) return [219, 68, 55, 255];
      return [242, 242, 242, 255];
    });
    const result = analyzeMarkers({ hierarchy, screenshotBuffer: googleLogoOnlyPng });
    expect(result.method).toBe("not_observed");
    expect(result.pickupFound).toBe(false);
    expect(result.dropoffFound).toBe(false);
    expect(result.passed).toBe(false);
  });
});

describe("F3 Apple Maps navigation log probe", () => {
  const HEADER =
    'Filtering the log data using "subsystem == "com.apple.Maps" OR composedMessage CONTAINS "maps.apple.com" OR composedMessage CONTAINS "daddr=""';

  it("rejects header-only log stream output", () => {
    const probe = parseAppleNavigationProbe({ streamText: `${HEADER}\n` });
    expect(probe.openedApp).toBeNull();
    expect(probe.url).toBeNull();
    expect(probe.latitude).toBeNull();
    expect(probe.longitude).toBeNull();

    const check = checkScenario("navigation_apple_maps", [
      {
        seq: 1,
        at: "2026-12-25T00:00:00.000Z",
        scenario: "navigation_apple_maps",
        caller: "flow",
        method: "GET",
        host: "control",
        path: "tap_apple_nav",
        status: 200,
      },
      {
        seq: 2,
        at: "2026-12-25T00:00:01.000Z",
        scenario: "navigation_apple_maps",
        caller: "simulator",
        method: "POST",
        host: "control",
        path: "apple_nav",
        status: 200,
        note: { ...probe },
      },
    ]);
    expect(check.passed).toBe(false);
  });

  it("rejects URL logged by another process (e.g. DRTSDriverApp)", () => {
    const streamText = [
      HEADER,
      "2026-12-25 04:33:56.500 I  DRTSDriverApp[1:1] openURL http://maps.apple.com/?daddr=25.047924,121.517081&dirflg=d failed",
    ].join("\n");
    const probe = parseAppleNavigationProbe({ streamText });
    expect(probe.openedApp).toBeNull();
    expect(probe.url).toBeNull();
    expect(probe.latitude).toBeNull();
    expect(probe.longitude).toBeNull();

    const check = checkScenario("navigation_apple_maps", [
      {
        seq: 1,
        at: "2026-12-25T00:00:00.000Z",
        scenario: "navigation_apple_maps",
        caller: "flow",
        method: "GET",
        host: "control",
        path: "tap_apple_nav",
        status: 200,
      },
      {
        seq: 2,
        at: "2026-12-25T00:00:01.000Z",
        scenario: "navigation_apple_maps",
        caller: "simulator",
        method: "POST",
        host: "control",
        path: "apple_nav",
        status: 200,
        note: { ...probe },
      },
    ]);
    expect(check.passed).toBe(false);
  });

  it("accepts genuine Maps[pid:tid] [com.apple.Maps:MapsLaunch] _openURL / taskForURL lines", () => {
    const streamText = [
      HEADER,
      "2026-12-25 04:33:56.524 I  Maps[45847:1f829] [com.apple.Maps:MapsLaunch] [EP] _openURL: http://maps.apple.com/?daddr=25.047924,121.517081&dirflg=d sceneOptions: (null)",
      "2026-12-25 04:33:56.524 I  Maps[45847:1f829] [com.apple.Maps:MapsLaunch] taskForURL http://maps.apple.com/?daddr=25.047924,121.517081&dirflg=d",
    ].join("\n");
    const probe = parseAppleNavigationProbe({ streamText });
    expect(probe).toEqual({
      openedApp: "com.apple.Maps",
      url: "http://maps.apple.com/?daddr=25.047924,121.517081&dirflg=d",
      latitude: 25.047924,
      longitude: 121.517081,
      dirflg: "d",
      source: "url_daddr",
    });

    const check = checkScenario("navigation_apple_maps", [
      {
        seq: 1,
        at: "2026-12-25T00:00:00.000Z",
        scenario: "navigation_apple_maps",
        caller: "flow",
        method: "GET",
        host: "control",
        path: "tap_apple_nav",
        status: 200,
      },
      {
        seq: 2,
        at: "2026-12-25T00:00:01.000Z",
        scenario: "navigation_apple_maps",
        caller: "simulator",
        method: "POST",
        host: "control",
        path: "apple_nav",
        status: 200,
        note: { ...probe },
      },
    ]);
    expect(check.passed).toBe(true);
  });

  it("rejects checkScenario when openedApp is null even if url starts with maps.apple.com", () => {
    const check = checkScenario("navigation_apple_maps", [
      {
        seq: 1,
        at: "2026-12-25T00:00:00.000Z",
        scenario: "navigation_apple_maps",
        caller: "flow",
        method: "GET",
        host: "control",
        path: "tap_apple_nav",
        status: 200,
      },
      {
        seq: 2,
        at: "2026-12-25T00:00:01.000Z",
        scenario: "navigation_apple_maps",
        caller: "simulator",
        method: "POST",
        host: "control",
        path: "apple_nav",
        status: 200,
        note: {
          openedApp: null,
          url: "http://maps.apple.com/?daddr=25.047924,121.517081&dirflg=d",
          latitude: 25.047924,
          longitude: 121.517081,
          dirflg: "d",
          source: "url_daddr",
        },
      },
    ]);
    expect(check.passed).toBe(false);
  });
});

describe("receipts and negative tests", () => {
  it("passes both apple_map and google_map_test_key receipts with fixed unverified gates", async () => {
    await runFullHappyPath();
    const markers: MarkerAnalysis = {
      method: "accessibility_tree",
      pickupFound: true,
      dropoffFound: true,
      passed: true,
    };

    const appleReceipt = buildReceipt({
      build: {
        commit: BASELINE_ORIGIN_DEV_SHA,
        variant: "apple_map",
        googleMapsKeyMode: "absent",
        googleMapsPodLinked: false,
      },
      ui: passedUi(),
      events: service.events,
      markers,
    });
    expect(appleReceipt.scenarios.filter((s) => !s.passed)).toEqual([]);
    expect(appleReceipt.passed).toBe(true);
    expect(appleReceipt.signing.signed).toBe(false);
    expect(appleReceipt.signing.appleCertificate).toBe(false);
    expect(appleReceipt.signing.easBuild).toBe(false);
    expect(appleReceipt.notVerified).toEqual({
      physicalDevice: "unverified",
      releaseSigning: "unverified",
      realGoogleMapsKey: "unverified",
      googleMapsTiles: "unverified",
      androidNoMapCoordinateNavigation: "unverified",
    });

    const googleReceipt = buildReceipt({
      build: {
        commit: BASELINE_ORIGIN_DEV_SHA,
        variant: "google_map_test_key",
        googleMapsKeyMode: "synthetic_test_key",
        googleMapsPodLinked: true,
      },
      ui: passedUi(),
      events: service.events,
      markers: {
        method: "not_observed",
        pickupFound: false,
        dropoffFound: false,
        passed: false,
      },
    });
    expect(googleReceipt.passed).toBe(true);
    expect(googleReceipt.notVerified.googleMapsTiles).toBe("unverified");
  });

  it("fails when any scenario was not executed (negative test: unexecuted scenario)", async () => {
    await runFullHappyPath();
    const ui = passedUi();
    delete ui.navigation_apple_maps;
    const receipt = buildReceipt({
      build: {
        variant: "apple_map",
        googleMapsKeyMode: "absent",
        googleMapsPodLinked: false,
      },
      ui,
      events: service.events,
      markers: {
        method: "accessibility_tree",
        pickupFound: true,
        dropoffFound: true,
        passed: true,
      },
    });
    expect(receipt.passed).toBe(false);
    const missing = receipt.scenarios.find(
      (item) => item.scenario === "navigation_apple_maps",
    );
    expect(missing?.screen).toBe("not_run");
    expect(missing?.passed).toBe(false);
  });

  it("fails when screen passes but request log mismatches (negative test suite)", async () => {
    await runFullHappyPath();
    const a11yOk: MarkerAnalysis = {
      method: "accessibility_tree",
      pickupFound: true,
      dropoffFound: true,
      passed: true,
    };

    // 1. Apple map build missing marker proof
    const noMarkers = buildReceipt({
      build: {
        variant: "apple_map",
        googleMapsKeyMode: "absent",
        googleMapsPodLinked: false,
      },
      ui: passedUi(),
      events: service.events,
      markers: {
        method: "not_observed",
        pickupFound: false,
        dropoffFound: false,
        passed: false,
      },
    });
    expect(noMarkers.passed).toBe(false);

    // 2. Missing registration request
    const noReg = service.events.filter(
      (event) => event.path !== "/api/auth/driver/device/register",
    );
    expect(checkScenario("driver_register_and_open_trip", noReg).passed).toBe(
      false,
    );

    // 3. Google navigation wrong destination coordinate
    const badGoogle = service.events.map((event) =>
      event.host === HOSTS.googleNav && event.path === "/maps/dir/"
        ? {
            ...event,
            query: {
              api: "1",
              destination: "25.000000,121.000000",
              travelmode: "driving",
            },
          }
        : event,
    );
    expect(checkScenario("navigation_google_maps", badGoogle).passed).toBe(
      false,
    );

    // 4. Apple navigation wrong destination coordinate
    const badApple = service.events.map((event) =>
      event.caller === "simulator" && event.path === "apple_nav"
        ? {
            ...event,
            note: {
              ...event.note,
              latitude: 25.0,
              longitude: 121.0,
            },
          }
        : event,
    );
    expect(checkScenario("navigation_apple_maps", badApple).passed).toBe(false);

    // 5. Missing-coordinates depart sent 0 times
    const zeroDepart = service.events.filter(
      (event) => !event.path.endsWith("/depart"),
    );
    expect(
      checkScenario("trip_missing_coordinates_and_action", zeroDepart).passed,
    ).toBe(false);

    // 6. Missing-coordinates depart sent 2 times
    const extraDepartEvent: RecordedEvent = {
      seq: service.events.length + 1,
      at: "2026-12-25T00:05:03.000Z",
      scenario: "trip_missing_coordinates_and_action",
      caller: "app",
      method: "POST",
      host: HOSTS.api,
      path: `/api/driver/tasks/${FIXTURES.missingCoords.taskId}/depart`,
      status: 409,
      note: { authenticated: true, duplicate: true },
    };
    expect(
      checkScenario("trip_missing_coordinates_and_action", [
        ...service.events,
        extraDepartEvent,
      ]).passed,
    ).toBe(false);

    // 7. Stray navigation during missing-coordinates scenario
    const strayNav: RecordedEvent = {
      seq: service.events.length + 2,
      at: "2026-12-25T00:05:04.000Z",
      scenario: "trip_missing_coordinates_and_action",
      caller: "browser",
      method: "GET",
      host: HOSTS.googleNav,
      path: "/maps/dir/",
      status: 200,
    };
    expect(
      checkScenario("trip_missing_coordinates_and_action", [
        ...service.events,
        strayNav,
      ]).passed,
    ).toBe(false);

    // 8. Refused host contacted
    const refusedHost: RecordedEvent = {
      seq: service.events.length + 3,
      at: "2026-12-25T00:05:05.000Z",
      scenario: "trip_map_with_coordinates",
      caller: "refused",
      method: "GET",
      host: REFUSED_HOSTS[0]!,
      path: "/health",
      status: 421,
    };
    expect(
      checkScenario("trip_map_with_coordinates", [...service.events, refusedHost], {
        build: {
          variant: "apple_map",
          googleMapsKeyMode: "absent",
          googleMapsPodLinked: false,
        },
        markers: a11yOk,
      }).passed,
    ).toBe(false);
  });
});

describe("workflow, script, flow, and README invariants", () => {
  it("defines two independent macos-15 jobs with no secrets, EAS, or prebuild", () => {
    const workflow = readRepo(".github/workflows/driver-ios-trip-map-simulator.yml");
    expect(workflow).toContain("apple-map-simulator:");
    expect(workflow).toContain("google-map-simulator:");
    expect(workflow).not.toMatch(/^\s*needs:/m);
    expect(workflow).toContain("if: ${{ !github.event.repository.private }}");
    expect(workflow).toContain("ref: ${{ github.event.pull_request.head.sha }}");
    expect(workflow).not.toContain("secrets.");
    expect(workflow).not.toContain("eas build");
    expect(workflow).toContain("SIMULATED-NON-REAL-IOS-MAPS-KEY-DO-NOT-USE");
    expect(workflow).toContain("pnpm --filter \"@drts/driver-app...\" --filter \".\"");
  });

  it("checks API host before build, maps www.google.com after build, and avoids prebuild", () => {
    const script = readRepo("tests/e2e/driver-native-ios-map/run-simulator.sh");
    const nonCommentLines = script
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(nonCommentLines).not.toMatch(/expo\s+prebuild/);
    expect(script).toContain("MAESTRO_VERSION=2.13.0");
    expect(script).toContain("MAESTRO_SHA256=");
    expect(script).toContain("AIza*");
    expect(script).toContain("Signature=adhoc");
    expect(script).toContain("__entitlements");
    expect(script).toContain("pnpm --filter \"@drts/contracts\" build");
    expect(script.indexOf("verify_loopback_https \"$name\" \"/health\"")).toBeLessThan(
      script.indexOf("map_post_build_hosts"),
    );
    expect(script.indexOf("install_maestro")).toBeLessThan(
      script.indexOf("map_post_build_hosts"),
    );
    expect(POST_BUILD_HOSTS).toContain("www.google.com");
  });

  it("records parent task and baseline origin/dev SHA in README", () => {
    const readme = readRepo("tests/e2e/driver-native-ios-map/README.md");
    expect(readme).toContain(TASK_ID);
    expect(readme).toContain(PARENT_TASK_ID);
    expect(readme).toContain(BASELINE_ORIGIN_DEV_SHA);
    expect(readme).toContain("PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-DEV-6");
  });

  it("hardens trip-flow.yaml against missed phone input, number-pad hideKeyboard failure, MapView scroll hijacking, and OS alerts", () => {
    const flow = readRepo("tests/e2e/driver-native-ios-map/trip-flow.yaml");
    expect(flow).not.toContain("hideKeyboard");
    expect(flow).toContain('tapOn: "0912 345 678"');
    expect(flow).toContain('assertVisible: "0900000123"');
    expect(flow).toContain('tapOn: "請輸入六位數註冊碼"');
    expect(flow).toContain('tapOn: "六位數註冊碼"');
    expect(flow).toContain("start: 94%, 73%");
    expect(flow).toContain("assertVisible: 車隊派單");
    expect(flow).toContain("assertVisible: 停靠點地圖");
    expect(flow).toContain("notVisible: 裝置未啟用");
    expect(flow).toContain("visible: Allow");
  });

  it("copies Maestro takeScreenshot output into evidence screens directory", () => {
    const script = readRepo("tests/e2e/driver-native-ios-map/run-simulator.sh");
    expect(script).toContain("find \"$OUT/maestro/$name\" -path '*/takeScreenshot/*.png'");
    expect(script).toContain('"$OUT/screens/"');
  });

  it("waits for Apple nav button dismissal and captures live Maps logs before hierarchy dump", () => {
    const flow = readRepo("tests/e2e/driver-native-ios-map/trip-flow.yaml");
    const appleStart = flow.indexOf("SCENARIO == 'navigation_apple_maps'");
    const appleEnd = flow.indexOf("SCENARIO == 'trip_missing_coordinates_and_action'");
    const appleSection = flow.slice(appleStart, appleEnd);
    expect(appleSection).toContain("notVisible: 用 Apple 導航到下車點");
    expect(appleSection).not.toContain("notVisible: 行程地圖");

    const script = readRepo("tests/e2e/driver-native-ios-map/run-simulator.sh");
    expect(script).toContain("log stream --level info");
    expect(script).toContain("apple-nav-stream.log");
    expect(script).toContain('stop_process "$WORK/apple-nav-stream.pid"');
    expect(script).toContain('node "$SERVICE" probe-apple-nav');
    expect(script).toContain("\\[com\\.apple\\.Maps:MapsLaunch\\]");
    const logShowIdx = script.indexOf('> "$OUT/apple-nav-log.txt"');
    const hierarchyIdx = script.indexOf('> "$OUT/hierarchies/navigation_apple_maps.json"');
    expect(logShowIdx).toBeGreaterThan(-1);
    expect(hierarchyIdx).toBeGreaterThan(logShowIdx);
  });

  it("F1 regression: uses full-string regex patterns matching actual StopCoordinateCard labels both positively and negatively", () => {
    const flow = readRepo("tests/e2e/driver-native-ios-map/trip-flow.yaml");
    const withCoordsStart = flow.indexOf("SCENARIO == 'trip_map_with_coordinates'");
    const withCoordsEnd = flow.indexOf("SCENARIO == 'navigation_google_maps'");
    const withCoordsSection = flow.slice(withCoordsStart, withCoordsEnd);

    const missingStart = flow.indexOf("SCENARIO == 'trip_missing_coordinates_and_action'");
    const missingSection = flow.slice(missingStart);

    const unquote = (raw: string) => raw.trim().replace(/^["']|["']$/g, "");
    const extractPatterns = (section: string, command: string) =>
      [...section.matchAll(new RegExp(`- ${command}:\\s*(.+)$`, "gm"))].map((m) =>
        unquote(m[1]!),
      );

    const positivePatterns = extractPatterns(withCoordsSection, "assertVisible");
    const negativePatterns = extractPatterns(missingSection, "assertNotVisible");
    const googleNeg = negativePatterns.filter((p) => p.includes("Google 導航"));
    const appleNeg = negativePatterns.filter((p) => p.includes("Apple 導航"));

    expect(googleNeg.length).toBeGreaterThanOrEqual(2);
    expect(appleNeg.length).toBeGreaterThanOrEqual(2);
    for (const pattern of [...googleNeg, ...appleNeg]) {
      expect(positivePatterns).toContain(pattern);
    }

    const fullMatch = (pattern: string, text: string) =>
      new RegExp(`^(?:${pattern})$`, "i").test(text);

    // Old unanchored literals fail Maestro full-string matching against actual button labels.
    expect(fullMatch("Google 導航", "用 Google 導航到上車點")).toBe(false);
    expect(fullMatch("Apple 導航", "用 Apple 導航到上車點")).toBe(false);

    const googlePattern = googleNeg[0]!;
    const applePattern = appleNeg[0]!;
    expect(fullMatch(googlePattern, "用 Google 導航到上車點")).toBe(true);
    expect(fullMatch(googlePattern, "用 Google 導航到下車點")).toBe(true);
    expect(fullMatch(googlePattern, "用 Apple 導航到上車點")).toBe(false);
    expect(fullMatch(applePattern, "用 Apple 導航到上車點")).toBe(true);
    expect(fullMatch(applePattern, "用 Apple 導航到下車點")).toBe(true);
    expect(fullMatch(applePattern, "用 Google 導航到下車點")).toBe(false);

    const missingScreenTexts = [
      "上下車點還沒有座標",
      "這個地點沒有座標，請聯絡派車台。",
      "座標資料不完整；畫面保留地址與替代指引，導航按鈕僅在座標有效時啟用。",
      "缺少座標",
    ];
    for (const text of missingScreenTexts) {
      expect(fullMatch(googlePattern, text)).toBe(false);
      expect(fullMatch(applePattern, text)).toBe(false);
    }
  });

  it("F2 regression: fails trip_map_with_coordinates when maestro hierarchy dump fails", () => {
    const script = readRepo("tests/e2e/driver-native-ios-map/run-simulator.sh");
    const start = script.indexOf('if [[ "$name" == "trip_map_with_coordinates" ]]; then');
    const end = script.indexOf('if [[ "$name" == "navigation_apple_maps" ]]; then', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = script.slice(start, end);
    expect(block).not.toContain('trip_map_with_coordinates.json" 2>/dev/null || true');
    expect(block).toContain('rm -f "$OUT/hierarchies/trip_map_with_coordinates.json"');
    expect(block).toContain("result=failed");
  });

  it("sets extended Maestro driver startup timeout and disables update check", () => {
    const script = readRepo("tests/e2e/driver-native-ios-map/run-simulator.sh");
    expect(script).toContain("MAESTRO_DRIVER_STARTUP_TIMEOUT=420000");
    expect(script).toContain("MAESTRO_DISABLE_UPDATE_CHECK=true");
  });

  it("exposes standalone nav-destination heading on simulated /maps/dir/ page", async () => {
    await control("/scenario/navigation_google_maps");
    const reply = await sendRaw(
      `https://${HOSTS.googleNav}/maps/dir/?api=1&destination=25.033964%2C121.564468&travelmode=driving`,
    );
    expect(reply.status).toBe(200);
    expect(reply.text).toContain(
      '<h2 id="nav-destination">25.033964,121.564468</h2>',
    );
  });
});
