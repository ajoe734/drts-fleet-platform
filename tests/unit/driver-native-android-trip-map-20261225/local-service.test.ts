import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  request as httpRequest,
  type RequestListener,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDriverBearerClient, createPublicClient } from "@drts/api-client";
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

interface ParsedNavigationUri {
  valid: boolean;
  uri: string;
  coordinate?: string;
  latitude?: number;
  longitude?: number;
  mode?: string;
  reason?: string;
}

interface SchemeCapture {
  captured: boolean;
  source: string;
  action: string | null;
  uri: string | null;
  coordinate: string | null;
  latitude: number | null;
  longitude: number | null;
  mode: string | null;
  handlerPackage: string | null;
  reason?: string;
}

interface BoundsRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface MarkerNode {
  nodeIndex: number;
  className: string;
  label: string;
  bounds: BoundsRect;
  centroid: { x: number; y: number };
  matchesPickup: boolean;
  matchesDropoff: boolean;
}

interface HierarchyReport {
  format: string;
  nodeCount: number;
  hasMapAccessibilityNode: boolean;
  mapAccessibilityLabel: string | null;
  hasNativeMapClass: boolean;
  hasMapComponent: boolean;
  hasGoogleMapLabel: boolean;
  hasAppleMapLabel: boolean;
  hasNoMapPrompt: boolean;
  mapBounds: BoundsRect | null;
  rootBounds: BoundsRect | null;
  mapOverlayControls: Array<{
    className: string;
    resourceId: string;
    bounds: BoundsRect;
  }>;
  markerNodes: MarkerNode[];
}

interface EvidenceFileRef {
  path: string | null;
  sha256: string | null;
}

interface InspectedEvidence {
  hierarchy: EvidenceFileRef;
  screenshot: EvidenceFileRef;
  logcat: EvidenceFileRef;
}

interface GoogleMapsDiagnostic {
  present: boolean;
  path: string | null;
  sha256: string | null;
  authorizationFailure: boolean;
  matchedSyntheticKey: boolean;
  renderer: string | null;
  gmsPackageVersion: string | null;
  mapsRendererVersion: string | null;
  matchedLines: string[];
}

interface SingleMarkerEvidence {
  stop: "pickup" | "dropoff";
  expectedTitle: string;
  expectedPinColor: string;
  found: boolean;
  status: "verified" | "not_observed";
  source: "native_accessibility_node" | "screenshot_pin_analysis" | "none";
  evidencePath: string | null;
  evidenceSha256: string | null;
  inspectedEvidence: InspectedEvidence;
  label: string | null;
  bounds: BoundsRect | null;
  centroid: { x: number; y: number } | null;
  cluster: { pixels: number; width: number; height: number } | null;
}

interface MarkerVerificationReport {
  method:
    | "native_accessibility_node"
    | "screenshot_pin_analysis"
    | "not_observed";
  pickupFound: boolean;
  dropoffFound: boolean;
  distinctMarkers: boolean;
  separated: boolean;
  centroidDistancePx: number;
  passed: boolean;
  unobservedCause:
    | "synthetic_key_google_maps_authorization_failure"
    | "unobserved_without_auth_failure"
    | null;
  pickup: SingleMarkerEvidence;
  dropoff: SingleMarkerEvidence;
  evidenceFiles: InspectedEvidence;
  googleMapsDiagnostic: GoogleMapsDiagnostic;
  accessibilityTree: {
    mapViewPresent: boolean;
    pickupCandidateCount: number;
    dropoffCandidateCount: number;
    distinctPairFound: boolean;
    centroidDistancePx: number;
    minSeparationPx: number;
    source: {
      flowPickupA11y: boolean;
      flowDropoffA11y: boolean;
      treePickupA11y: boolean;
      treeDropoffA11y: boolean;
    };
  } | null;
  screenshotAnalysis: {
    skipped?: boolean;
    reason?: string;
    error?: string;
    cropBounds?: BoundsRect;
    excludedRegions?: BoundsRect[];
    excludedPixelCount?: number;
    effectiveScale?: number;
    pickupGreenPixels?: number;
    dropoffRedPixels?: number;
    pickupFound?: boolean;
    dropoffFound?: boolean;
    separated?: boolean;
    passed?: boolean;
  } | null;
  problems: string[];
}

interface ScenarioCheck {
  scenario: string;
  acceptance: string;
  passed: boolean;
  mapComponentPassed?: boolean;
  markerVerificationPassed?: boolean;
  problems: string[];
  sequence: Record<string, number | null>;
}

interface Receipt {
  schemaVersion: number;
  task: string;
  parentTask: string;
  baselineOriginDevSha: string;
  requiredAncestors: readonly string[];
  environment: string;
  signing: { signed: boolean; playStoreSigning: boolean; easBuild: boolean };
  simulated: string[];
  hierarchies: {
    noKey: HierarchyReport | null;
    testKey: HierarchyReport | null;
  };
  markers: MarkerVerificationReport;
  markerVerificationStatus:
    | "verified"
    | "unobserved_synthetic_key_auth_failure"
    | "failed";
  notVerified: {
    physicalDevice: string;
    releaseSigning: string;
    realGoogleMapsKey: string;
    googleMapsTiles: string;
    realGoogleMaps: string;
  };
  buildProblems: string[];
  scenarios: Array<{
    scenario: string;
    screen: string;
    server: string;
    mapComponentPassed?: boolean;
    markerVerificationPassed?: boolean;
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

interface NavigationTarget {
  readonly key: string;
  readonly stop: "pickup" | "dropoff";
  readonly provider: "google" | "system";
  readonly coordinate: string;
  readonly expectedLat: number;
  readonly expectedLng: number;
}

interface LocalServiceModule {
  TASK_ID: string;
  PARENT_TASK_ID: string;
  BASELINE_ORIGIN_DEV_SHA: string;
  REQUIRED_ANCESTOR_SHAS: readonly string[];
  MARKER_SPECS: {
    pickup: {
      stop: "pickup";
      title: string;
      address: string;
      pinColor: string;
    };
    dropoff: {
      stop: "dropoff";
      title: string;
      address: string;
      pinColor: string;
    };
  };
  TEST_GOOGLE_MAPS_KEY: string;
  TEST_NAV_RECEIVER_PACKAGE: string;
  HOSTS: { api: string; googleNav: string };
  API_HOSTS: readonly string[];
  BROWSER_HOSTS: readonly string[];
  ALL_HOSTS: readonly string[];
  REFUSED_HOSTS: readonly string[];
  EXPECTED_COORDINATES: { pickup: string; dropoff: string };
  NAVIGATION_TARGETS: readonly NavigationTarget[];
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
  parseAndroidNavigationUri(rawUri: string): ParsedNavigationUri;
  parseSchemeIntentCapture(input?: {
    receiverTsv?: string;
    dumpsysText?: string;
    handlerPackage?: string;
  }): SchemeCapture;
  inspectAndroidMapHierarchy(rawText: string): HierarchyReport;
  inspectGoogleMapsLogcat(
    logcatText?: string,
    options?: { expectedSyntheticKey?: string; logcatPath?: string | null },
  ): GoogleMapsDiagnostic;
  isKnownSyntheticKeyAuthLimitation(receipt: unknown): boolean;
  analyzeAndroidMapMarkers(input?: {
    hierarchyText?: string;
    hierarchy?: HierarchyReport | null;
    hierarchyPath?: string | null;
    hierarchySha256?: string | null;
    screenshotBuffer?: Buffer | null;
    screenshotPath?: string | null;
    logcatText?: string;
    logcatPath?: string | null;
    events?: RecordedEvent[];
    minPinPixels?: number;
    minPinDimensionPx?: number;
    minSeparationPx?: number;
  }): MarkerVerificationReport;
  createLocalService(options?: {
    now?: () => Date;
    waitMs?: number;
  }): LocalServiceInstance;
  checkScenario(
    name: string,
    events: RecordedEvent[],
    options?: {
      build?: Record<string, unknown>;
      hierarchies?: {
        noKey?: HierarchyReport | null;
        testKey?: HierarchyReport | null;
      };
      markers?: MarkerVerificationReport | null;
    },
  ): ScenarioCheck;
  buildReceipt(input: {
    build: Record<string, unknown>;
    ui?: Record<string, string>;
    events?: RecordedEvent[];
    hierarchies?: {
      noKey?: HierarchyReport | null;
      testKey?: HierarchyReport | null;
    };
    markers?: MarkerVerificationReport | null;
  }): Receipt;
}

const ROOT = path.resolve(__dirname, "../../..");
const readRepo = (relPath: string) =>
  readFileSync(path.join(ROOT, relPath), "utf8");

const localService = (await import(
  "../../e2e/driver-native-android-trip-map/local-service.mjs" as string
)) as LocalServiceModule;

const iosLocalService = (await import(
  "../../e2e/driver-native-ios-map/local-service.mjs" as string
)) as {
  FIXTURES: LocalServiceModule["FIXTURES"];
  SIM_DRIVER: LocalServiceModule["SIM_DRIVER"];
  REFUSED_HOSTS: readonly string[];
};

const {
  ALL_HOSTS,
  API_HOSTS,
  BASELINE_ORIGIN_DEV_SHA,
  BROWSER_HOSTS,
  EXPECTED_COORDINATES,
  FIXTURES,
  HOSTS,
  MARKER_SPECS,
  NAVIGATION_TARGETS,
  PARENT_TASK_ID,
  REFUSED_HOSTS,
  REQUIRED_ANCESTOR_SHAS,
  SCENARIOS,
  SIM_DRIVER,
  TASK_ID,
  TEST_GOOGLE_MAPS_KEY,
  TEST_NAV_RECEIVER_PACKAGE,
  analyzeAndroidMapMarkers,
  buildReceipt,
  checkScenario,
  createLocalService,
  inspectAndroidMapHierarchy,
  inspectGoogleMapsLogcat,
  isKnownSyntheticKeyAuthLimitation,
  parseAndroidNavigationUri,
  parseSchemeIntentCapture,
} = localService;

const NO_KEY_APK_SHA = "a".repeat(64);
const TEST_KEY_APK_SHA = "b".repeat(64);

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
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowSize = width * 4 + 1;
  const raw = Buffer.alloc(height * rowSize);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowSize] = 0;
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

const NO_KEY_HIERARCHY_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1080,2400]">
    <node index="0" text="行程地圖" resource-id="" class="android.widget.TextView" content-desc="" bounds="[48,300][400,360]" />
    <node index="1" text="請用下方按鈕開啟導航" resource-id="" class="android.widget.TextView" content-desc="" bounds="[48,370][700,430]" />
    <node index="2" text="台北市信義區市府路 45 號（模擬上車點）" resource-id="" class="android.widget.TextView" content-desc="" bounds="[48,600][900,660]" />
    <node index="3" text="25.033964, 121.564468" resource-id="" class="android.widget.TextView" content-desc="" bounds="[48,670][700,720]" />
  </node>
</hierarchy>`;

const TEST_KEY_HIERARCHY_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1080,2400]">
    <node index="0" text="行程地圖" resource-id="" class="android.widget.TextView" content-desc="" bounds="[48,300][400,360]" />
    <node index="1" text="Google 地圖" resource-id="" class="android.widget.TextView" content-desc="" bounds="[48,370][400,430]" />
    <node index="2" text="" resource-id="" class="com.rnmaps.maps.MapView" content-desc="停靠點地圖" bounds="[48,450][1032,1170]" />
    <node index="3" text="" resource-id="" class="android.view.View" content-desc="1. 上車點. 台北市信義區市府路 45 號（模擬上車點）" bounds="[260,720][350,830]" />
    <node index="4" text="" resource-id="" class="android.view.View" content-desc="2. 下車點. 台北市中正區北平西路 3 號（模擬下車點）" bounds="[700,680][790,790]" />
  </node>
</hierarchy>`;

const NO_KEY_HIERARCHY = inspectAndroidMapHierarchy(NO_KEY_HIERARCHY_XML);
const TEST_KEY_HIERARCHY = inspectAndroidMapHierarchy(TEST_KEY_HIERARCHY_XML);
const TEST_KEY_MARKERS = analyzeAndroidMapMarkers({
  hierarchyText: TEST_KEY_HIERARCHY_XML,
  hierarchyPath: "hierarchies/test_key.xml",
});

function makeBuild(overrides: Record<string, unknown> = {}) {
  const base = {
    commit: BASELINE_ORIGIN_DEV_SHA,
    runId: "123456789",
    runAttempt: "1",
    runner: "ubuntu-24.04",
    android: { release: "13", api: "33", fingerprint: "google/sdk" },
    builds: {
      noKey: {
        googleMapsKeyEmpty: true,
        manifestMetaDataLinked: true,
        googleMapsKeyMode: "absent",
        apkSha256: NO_KEY_APK_SHA,
        bundleSha256: "c".repeat(64),
      },
      testKey: {
        googleMapsKeyMode: "synthetic_test_key",
        googleMapsKeyMatchesSynthetic: true,
        manifestMetaDataLinked: true,
        apkSha256: TEST_KEY_APK_SHA,
        bundleSha256: "d".repeat(64),
      },
    },
    googleNavigationPaths: {
      preinstalledHandlerPresent: false,
      webFallbackHandlerDisabledOrAbsent: true,
    },
    googleNavigationHandler: {
      activePackage: TEST_NAV_RECEIVER_PACKAGE,
      resolvedActivity: `${TEST_NAV_RECEIVER_PACKAGE}/.NavReceiverActivity`,
      testOnlyReceiverInstalled: true,
      preinstalledHandlerPresent: false,
    },
  };
  return { ...base, ...overrides };
}

function makeAllPassedUi(): Record<string, string> {
  return Object.fromEntries(
    Object.keys(SCENARIOS).map((name) => [name, "passed"]),
  );
}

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
  return res.json();
}

function makeApiFetch(hostHeader: string): typeof fetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
    }
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    const rawOpts: {
      method: string;
      headers: Record<string, string>;
      body?: string;
      hostHeader: string;
    } = {
      method: init?.method ?? "GET",
      headers,
      hostHeader,
    };
    if (bodyText !== undefined) rawOpts.body = bodyText;
    const response = await sendRaw(rawUrl, rawOpts);
    return new Response(response.text, {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    });
  };
}

const originalFetch = globalThis.fetch;

async function runFullHappyPath(): Promise<{
  events: RecordedEvent[];
  accessToken: string;
}> {
  const apiBase = `https://${HOSTS.api}`;
  const routedFetch = makeApiFetch(HOSTS.api);
  const publicClient = createPublicClient(apiBase);

  try {
    // Scenario 1: driver_register_and_open_trip
    await control("/scenario/driver_register_and_open_trip");
    globalThis.fetch = routedFetch;
    const regResult = await publicClient.registerDriverDevice({
      registrationContact: SIM_DRIVER.registrationContact,
      registrationCode: SIM_DRIVER.registrationCode,
      deviceId: "emulator-device-1",
      deviceLabel: "Android Emulator",
    });
    const accessToken = regResult.accessToken;
    const driverClient = createDriverBearerClient(apiBase, accessToken);

    const tasks = await driverClient.listDriverTasksWithMeta();
    const firstTask = tasks.items[0] as DriverTaskRecord;
    expect(firstTask.taskId).toBe(FIXTURES.withCoords.taskId);
    const views =
      (await driverClient.listUnifiedDriverTasksWithMeta()) as UnifiedDriverTaskListResponse;
    expect(views.items[0]?.taskId).toBe(FIXTURES.withCoords.taskId);
    const order = (await driverClient.getDriverTaskOrder(
      firstTask.taskId,
    )) as OwnedOrderRecord;
    expect(order.pickup.lat).toBe(FIXTURES.withCoords.pickup.lat);
    const presence =
      (await driverClient.getPlatformPresence()) as PlatformPresenceSummary;
    expect(presence.driverId).toBe(SIM_DRIVER.driverId);
    globalThis.fetch = originalFetch;

    const model = buildDriverTripNavigationModel({ task: firstTask, order });
    expect(model.hasPickupCoordinate).toBe(true);
    expect(model.hasDropoffCoordinate).toBe(true);

    // Scenario 2: no_key_trip_without_map
    await control("/scenario/no_key_trip_without_map");
    globalThis.fetch = routedFetch;
    await driverClient.getDriverTaskOrder(FIXTURES.withCoords.taskId);
    globalThis.fetch = originalFetch;
    await control("/mark/no_key_addresses_and_coords_visible");

    // Scenario 3: navigation_web_fallback_all_four (no google.navigation: handler)
    await control("/scenario/navigation_web_fallback_all_four");
    for (const target of NAVIGATION_TARGETS) {
      await control(`/mark/tap_web_${target.key}`);
      const stop =
        target.stop === "pickup" ? model.stops.pickup : model.stops.dropoff;
      const navResult = await openDriverNavigation({
        stop,
        provider: target.provider,
        platform: "android",
        linking: {
          canOpenURL: async () => false,
          openURL: async (url: string) => {
            const parsed = new URL(url);
            expect(parsed.host).toBe(HOSTS.googleNav);
            const res = await sendRaw(url, { hostHeader: HOSTS.googleNav });
            expect(res.status).toBe(200);
          },
        },
      });
      expect(navResult.status).toBe("opened");
      if (navResult.status === "opened") {
        expect(navResult.fallback).toBe(true);
      }
    }

    // Scenario 4: navigation_scheme_handler_and_return_action
    await control("/scenario/navigation_scheme_handler_and_return_action");
    for (const target of NAVIGATION_TARGETS) {
      await control(`/mark/tap_scheme_${target.key}`);
      const stop =
        target.stop === "pickup" ? model.stops.pickup : model.stops.dropoff;
      let openedUri = "";
      const navResult = await openDriverNavigation({
        stop,
        provider: target.provider,
        platform: "android",
        linking: {
          canOpenURL: async (url: string) =>
            url.startsWith("google.navigation:"),
          openURL: async (url: string) => {
            openedUri = url;
          },
        },
      });
      expect(navResult.status).toBe("opened");
      if (navResult.status === "opened") {
        expect(navResult.fallback).toBe(false);
      }
      const captured = parseSchemeIntentCapture({
        receiverTsv: `android.intent.action.VIEW\t${openedUri}\n`,
        handlerPackage: TEST_NAV_RECEIVER_PACKAGE,
      });
      expect(captured.captured).toBe(true);
      await control("/observe/scheme_nav", {
        ...captured,
        stop: target.stop,
        provider: target.provider,
        resolvedActivity: `${TEST_NAV_RECEIVER_PACKAGE}/.NavReceiverActivity`,
      });
    }
    await control("/mark/returned_from_nav_tap_depart");
    globalThis.fetch = routedFetch;
    await driverClient.departTask(FIXTURES.withCoords.taskId, {
      departedAt: "2026-12-25T01:00:00.000Z",
    });
    const afterReturnTasks = await driverClient.listDriverTasksWithMeta();
    expect(afterReturnTasks.items[0]?.status).toBe("enroute_pickup");
    globalThis.fetch = originalFetch;

    // Scenario 5: trip_missing_coordinates
    await control("/scenario/trip_missing_coordinates");
    globalThis.fetch = routedFetch;
    const missingTasks = await driverClient.listDriverTasksWithMeta();
    const missingTask = missingTasks.items[0] as DriverTaskRecord;
    expect(missingTask.taskId).toBe(FIXTURES.missingCoords.taskId);
    const missingOrder = (await driverClient.getDriverTaskOrder(
      missingTask.taskId,
    )) as OwnedOrderRecord;
    globalThis.fetch = originalFetch;
    const missingModel = buildDriverTripNavigationModel({
      task: missingTask,
      order: missingOrder,
    });
    expect(missingModel.hasPickupCoordinate).toBe(false);
    expect(missingModel.hasDropoffCoordinate).toBe(false);
    await control("/mark/tap_missing_coords_depart");
    globalThis.fetch = routedFetch;
    await driverClient.departTask(FIXTURES.missingCoords.taskId, {
      departedAt: "2026-12-25T02:00:00.000Z",
    });
    const afterMissingDepart = await driverClient.listDriverTasksWithMeta();
    expect(afterMissingDepart.items[0]?.status).toBe("enroute_pickup");
    globalThis.fetch = originalFetch;

    // Scenario 6: test_key_shows_google_map
    await control("/scenario/test_key_shows_google_map");
    globalThis.fetch = routedFetch;
    await driverClient.getDriverTaskOrder(FIXTURES.withCoords.taskId);
    globalThis.fetch = originalFetch;

    const events = (await control("/events")) as RecordedEvent[];
    return { events, accessToken };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

beforeEach(async () => {
  service = createLocalService({ waitMs: 500 });
  publicPort = await startServer(service.handlePublic);
  controlPort = await startServer(service.handleControl);
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const server of servers) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers = [];
});

describe("metadata and shared fixtures", () => {
  it("records task metadata, verified ancestors, host lists, and shared iOS fixtures", () => {
    expect(TASK_ID).toBe(
      "DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-DEV-3",
    );
    expect(PARENT_TASK_ID).toBe(
      "DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123",
    );
    expect(BASELINE_ORIGIN_DEV_SHA).toBe(
      "e7b3ece6f3f72056b97247c319122f5852dd302a",
    );
    expect(REQUIRED_ANCESTOR_SHAS).toEqual([
      "ad60ad3705c43ca1c2229b8c24e29a3d534655b7",
      "897540401c6ec0c6f245bce4bf05b276bc19fa97",
      "4e0fce4b9ed494d1f464df6245fc6531e2a43dd2",
    ]);
    expect(MARKER_SPECS.pickup.title).toBe("1. 上車點");
    expect(MARKER_SPECS.pickup.pinColor).toBe("#34D399");
    expect(MARKER_SPECS.dropoff.title).toBe("2. 下車點");
    expect(MARKER_SPECS.dropoff.pinColor).toBe("#F87171");
    expect(API_HOSTS).toEqual([HOSTS.api]);
    expect(BROWSER_HOSTS).toEqual([HOSTS.googleNav]);
    expect(ALL_HOSTS).toContain("api.driver-android-map.test");
    expect(ALL_HOSTS).toContain("www.google.com");
    expect(ALL_HOSTS).toContain("api.smarttransport.tw");
    expect(ALL_HOSTS).toContain("drts-api-kdhu6wzufa-uc.a.run.app");
    expect(TEST_GOOGLE_MAPS_KEY.startsWith("AIza")).toBe(false);
    expect(FIXTURES).toEqual(iosLocalService.FIXTURES);
    expect(SIM_DRIVER).toEqual(iosLocalService.SIM_DRIVER);
    expect(REFUSED_HOSTS).toEqual(iosLocalService.REFUSED_HOSTS);
    expect(EXPECTED_COORDINATES.pickup).toBe("25.033964,121.564468");
    expect(EXPECTED_COORDINATES.dropoff).toBe("25.047924,121.517081");
    expect(NAVIGATION_TARGETS).toHaveLength(4);
  });
});

describe("end-to-end contract and navigation logic", () => {
  it("passes all 6 scenarios with real @drts/api-client and driver-navigation", async () => {
    const { events, accessToken } = await runFullHappyPath();
    const receipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: TEST_KEY_HIERARCHY,
      },
      markers: TEST_KEY_MARKERS,
    });

    expect(receipt.passed).toBe(true);
    expect(receipt.markers.passed).toBe(true);
    expect(receipt.markers.method).toBe("native_accessibility_node");
    expect(receipt.markers.pickup.source).toBe("native_accessibility_node");
    expect(receipt.markers.dropoff.source).toBe("native_accessibility_node");
    expect(receipt.markers.pickup.evidenceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.markers.dropoff.evidenceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.buildProblems).toEqual([]);
    expect(receipt.signing).toMatchObject({
      signed: false,
      playStoreSigning: false,
      easBuild: false,
    });
    expect(receipt.notVerified).toEqual({
      physicalDevice: "unverified",
      releaseSigning: "unverified",
      realGoogleMapsKey: "unverified",
      googleMapsTiles: "unverified",
      realGoogleMaps: "unverified",
    });
    expect(
      receipt.simulated.some((line) => line.includes("receiver APK")),
    ).toBe(true);
    // Ensure no secrets leak into events or receipt.
    const serialized = JSON.stringify({ events, receipt });
    expect(serialized).not.toContain(accessToken);
    expect(serialized).not.toContain(SIM_DRIVER.registrationCode);
    expect(serialized).not.toContain(SIM_DRIVER.registrationContact);
  });

  it("supports preinstalled google.navigation: handler mode without mentioning test receiver", async () => {
    const { events } = await runFullHappyPath();
    const receipt = buildReceipt({
      build: makeBuild({
        googleNavigationPaths: {
          preinstalledHandlerPresent: true,
          webFallbackHandlerDisabledOrAbsent: true,
        },
        googleNavigationHandler: {
          activePackage: TEST_NAV_RECEIVER_PACKAGE,
          resolvedActivity: `${TEST_NAV_RECEIVER_PACKAGE}/.NavReceiverActivity`,
          testOnlyReceiverInstalled: false,
          preinstalledHandlerPresent: true,
        },
      }),
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: TEST_KEY_HIERARCHY,
      },
      markers: TEST_KEY_MARKERS,
    });
    expect(receipt.passed).toBe(true);
    expect(
      receipt.simulated.some((line) => line.includes("receiver APK")),
    ).toBe(false);
  });

  it("serves /_driver-browser-check as probe (not counted as /maps/dir/) and refuses unknown hosts outside setup", async () => {
    await control("/scenario/prepare_browser");
    const probe = await sendRaw(
      `http://${HOSTS.googleNav}/_driver-browser-check`,
      { hostHeader: HOSTS.googleNav },
    );
    expect(probe.status).toBe(200);
    expect(probe.text).toContain("DRTS 模擬瀏覽器就緒（非 Google）");

    await control("/scenario/no_key_trip_without_map");
    const refused = await sendRaw("http://api.smarttransport.tw/health", {
      hostHeader: "api.smarttransport.tw",
    });
    expect(refused.status).toBe(421);
    const events = (await control("/events")) as RecordedEvent[];
    expect(
      events.find((e) => e.path === "/_driver-browser-check")?.caller,
    ).toBe("probe");
    expect(events.find((e) => e.host === "api.smarttransport.tw")?.caller).toBe(
      "refused",
    );
  });
});

describe("negative tests (座標錯誤、少開一次、情境未執行、畫面與紀錄不符)", () => {
  it("fails on wrong destination coordinate in web fallback (座標錯誤)", async () => {
    const { events } = await runFullHappyPath();
    const mutated = events.map((event) =>
      event.scenario === "navigation_web_fallback_all_four" &&
      event.caller === "browser" &&
      event.path === "/maps/dir/" &&
      event.query?.destination === EXPECTED_COORDINATES.dropoff
        ? {
            ...event,
            query: {
              ...event.query,
              destination: "25.999999,121.999999",
            },
          }
        : event,
    );
    const result = checkScenario("navigation_web_fallback_all_four", mutated, {
      build: makeBuild(),
    });
    expect(result.passed).toBe(false);
    expect(
      result.problems.some((p) => p.includes("25.999999,121.999999")),
    ).toBe(true);
  });

  it("fails on wrong coordinate in google.navigation: scheme observation (座標錯誤)", async () => {
    const { events } = await runFullHappyPath();
    const mutated = events.map((event) =>
      event.scenario === "navigation_scheme_handler_and_return_action" &&
      event.caller === "emulator" &&
      event.note?.stop === "pickup" &&
      event.note?.provider === "google"
        ? {
            ...event,
            note: {
              ...event.note,
              uri: "google.navigation:q=25.000000,121.000000&mode=d",
              coordinate: "25.000000,121.000000",
            },
          }
        : event,
    );
    const result = checkScenario(
      "navigation_scheme_handler_and_return_action",
      mutated,
      { build: makeBuild() },
    );
    expect(result.passed).toBe(false);
    expect(
      result.problems.some((p) => p.includes("25.000000,121.000000")),
    ).toBe(true);
  });

  it("fails on redacted google.navigation:... URI in dumpsys", () => {
    const captured = parseSchemeIntentCapture({
      dumpsysText: `Intent { act=android.intent.action.VIEW dat=google.navigation:... cmp=${TEST_NAV_RECEIVER_PACKAGE}/.NavReceiverActivity }`,
      handlerPackage: TEST_NAV_RECEIVER_PACKAGE,
    });
    expect(captured.captured).toBe(false);
    expect(captured.reason).toBe("redacted_or_empty_query");
  });

  it("fails when pickup_google web fallback misses one open even though pickup_system has the same coordinates (少開一次)", async () => {
    const { events } = await runFullHappyPath();
    // Drop only the FIRST web /maps/dir/ request (between tap_web_pickup_google and tap_web_pickup_system).
    const firstWeb = events.find(
      (event) =>
        event.scenario === "navigation_web_fallback_all_four" &&
        event.caller === "browser" &&
        event.path === "/maps/dir/",
    );
    expect(firstWeb).toBeDefined();
    const mutated = events.filter((event) => event.seq !== firstWeb?.seq);
    const result = checkScenario("navigation_web_fallback_all_four", mutated, {
      build: makeBuild(),
    });
    expect(result.passed).toBe(false);
    expect(result.problems.some((p) => p.includes("pickup_google"))).toBe(true);
    expect(result.problems.some((p) => p.includes("expected exactly 4"))).toBe(
      true,
    );
  });

  it("fails when google.navigation: scheme scenario misses one open (少開一次)", async () => {
    const { events } = await runFullHappyPath();
    const dropoffSys = events.find(
      (event) =>
        event.scenario === "navigation_scheme_handler_and_return_action" &&
        event.caller === "emulator" &&
        event.note?.stop === "dropoff" &&
        event.note?.provider === "system",
    );
    expect(dropoffSys).toBeDefined();
    const mutated = events.filter((event) => event.seq !== dropoffSys?.seq);
    const result = checkScenario(
      "navigation_scheme_handler_and_return_action",
      mutated,
      { build: makeBuild() },
    );
    expect(result.passed).toBe(false);
    expect(result.problems.some((p) => p.includes("dropoff_system"))).toBe(
      true,
    );
    expect(result.problems.some((p) => p.includes("expected exactly 4"))).toBe(
      true,
    );
  });

  it("fails when any scenario is not executed (情境未執行)", async () => {
    const { events } = await runFullHappyPath();
    const ui = makeAllPassedUi();
    delete ui.test_key_shows_google_map;
    const receipt = buildReceipt({
      build: makeBuild(),
      ui,
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: TEST_KEY_HIERARCHY,
      },
    });
    expect(receipt.passed).toBe(false);
    const missing = receipt.scenarios.find(
      (s) => s.scenario === "test_key_shows_google_map",
    );
    expect(missing?.screen).toBe("not_run");
    expect(missing?.passed).toBe(false);
  });

  it("fails when events are empty even if all screens report passed (情境未執行)", () => {
    const receipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events: [],
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: TEST_KEY_HIERARCHY,
      },
    });
    expect(receipt.passed).toBe(false);
    expect(receipt.scenarios.every((s) => s.server === "failed")).toBe(true);
  });

  it("fails on screen vs record mismatches (畫面與紀錄不符)", async () => {
    const { events } = await runFullHappyPath();

    // 1. Screen passed, server failed due to duplicate depart on missing-coords task.
    const dupEvents: RecordedEvent[] = [
      ...events,
      {
        seq: events.length + 10,
        at: "2026-12-25T02:01:00.000Z",
        scenario: "trip_missing_coordinates",
        caller: "app",
        method: "POST",
        host: HOSTS.api,
        path: `/api/driver/tasks/${FIXTURES.missingCoords.taskId}/depart`,
        status: 409,
        note: { authenticated: true, duplicate: true },
      },
    ];
    expect(
      buildReceipt({
        build: makeBuild(),
        ui: makeAllPassedUi(),
        events: dupEvents,
        hierarchies: { noKey: NO_KEY_HIERARCHY, testKey: TEST_KEY_HIERARCHY },
      }).passed,
    ).toBe(false);

    // 2. Stray nav during missing-coords scenario.
    const strayMissingEvents: RecordedEvent[] = [
      ...events,
      {
        seq: events.length + 11,
        at: "2026-12-25T02:02:00.000Z",
        scenario: "trip_missing_coordinates",
        caller: "browser",
        method: "GET",
        host: HOSTS.googleNav,
        path: "/maps/dir/",
        status: 200,
        query: {
          api: "1",
          destination: EXPECTED_COORDINATES.pickup,
          travelmode: "driving",
        },
      },
    ];
    expect(
      checkScenario("trip_missing_coordinates", strayMissingEvents).passed,
    ).toBe(false);

    // 3. Stray web fallback during scheme scenario.
    const strayWebEvents: RecordedEvent[] = [
      ...events,
      {
        seq: events.length + 12,
        at: "2026-12-25T01:02:00.000Z",
        scenario: "navigation_scheme_handler_and_return_action",
        caller: "browser",
        method: "GET",
        host: HOSTS.googleNav,
        path: "/maps/dir/",
        status: 200,
        query: {
          api: "1",
          destination: EXPECTED_COORDINATES.pickup,
          travelmode: "driving",
        },
      },
    ];
    expect(
      checkScenario(
        "navigation_scheme_handler_and_return_action",
        strayWebEvents,
        { build: makeBuild() },
      ).passed,
    ).toBe(false);

    // 4. Refused host contacted outside setup.
    const refusedEvents: RecordedEvent[] = [
      ...events,
      {
        seq: events.length + 13,
        at: "2026-12-25T01:03:00.000Z",
        scenario: "no_key_trip_without_map",
        caller: "refused",
        method: "GET",
        host: "api.smarttransport.tw",
        path: "/health",
        status: 421,
      },
    ];
    const refusedReceipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events: refusedEvents,
      hierarchies: { noKey: NO_KEY_HIERARCHY, testKey: TEST_KEY_HIERARCHY },
    });
    expect(refusedReceipt.passed).toBe(false);
    expect(
      refusedReceipt.buildProblems.some((p) => p.includes("refused host")),
    ).toBe(true);

    // 5. Unexpected MapView in noKey hierarchy.
    const badNoKey = inspectAndroidMapHierarchy(TEST_KEY_HIERARCHY_XML);
    expect(
      checkScenario("no_key_trip_without_map", events, {
        build: makeBuild(),
        hierarchies: { noKey: badNoKey },
      }).passed,
    ).toBe(false);

    // 6. Missing Google Map label or MapView in testKey hierarchy.
    const badTestKey = inspectAndroidMapHierarchy(NO_KEY_HIERARCHY_XML);
    expect(
      checkScenario("test_key_shows_google_map", events, {
        build: makeBuild(),
        hierarchies: { testKey: badTestKey },
      }).passed,
    ).toBe(false);

    // 7. Identical APK SHA-256 hashes between noKey and testKey builds.
    const sameShaReceipt = buildReceipt({
      build: makeBuild({
        builds: {
          noKey: {
            googleMapsKeyEmpty: true,
            manifestMetaDataLinked: true,
            googleMapsKeyMode: "absent",
            apkSha256: NO_KEY_APK_SHA,
          },
          testKey: {
            googleMapsKeyMode: "synthetic_test_key",
            googleMapsKeyMatchesSynthetic: true,
            manifestMetaDataLinked: true,
            apkSha256: NO_KEY_APK_SHA,
          },
        },
      }),
      ui: makeAllPassedUi(),
      events,
      hierarchies: { noKey: NO_KEY_HIERARCHY, testKey: TEST_KEY_HIERARCHY },
    });
    expect(sameShaReceipt.passed).toBe(false);
    expect(
      sameShaReceipt.buildProblems.some((p) => p.includes("distinct")),
    ).toBe(true);

    // 8. Server passed, screen failed.
    const uiFailed = makeAllPassedUi();
    uiFailed.no_key_trip_without_map = "failed";
    const screenFailedReceipt = buildReceipt({
      build: makeBuild(),
      ui: uiFailed,
      events,
      hierarchies: { noKey: NO_KEY_HIERARCHY, testKey: TEST_KEY_HIERARCHY },
    });
    expect(screenFailedReceipt.passed).toBe(false);
    expect(
      screenFailedReceipt.scenarios.find(
        (s) => s.scenario === "no_key_trip_without_map",
      )?.passed,
    ).toBe(false);
  });
});

describe("parseAndroidNavigationUri and parseSchemeIntentCapture", () => {
  it("parses valid google.navigation URIs with comma and encoded comma", () => {
    expect(
      parseAndroidNavigationUri(
        "google.navigation:q=25.033964,121.564468&mode=d",
      ),
    ).toEqual({
      valid: true,
      uri: "google.navigation:q=25.033964,121.564468&mode=d",
      coordinate: "25.033964,121.564468",
      latitude: 25.033964,
      longitude: 121.564468,
      mode: "d",
    });
    expect(
      parseAndroidNavigationUri(
        "google.navigation:q=25.047924%2C121.517081&mode=d",
      ),
    ).toMatchObject({
      valid: true,
      coordinate: "25.047924,121.517081",
    });
  });

  it("rejects wrong mode, out-of-range coordinates, and non-google.navigation scheme", () => {
    expect(
      parseAndroidNavigationUri(
        "google.navigation:q=25.033964,121.564468&mode=w",
      ).valid,
    ).toBe(false);
    expect(
      parseAndroidNavigationUri("google.navigation:q=95.0,121.5&mode=d").valid,
    ).toBe(false);
    expect(
      parseAndroidNavigationUri("https://www.google.com/maps/dir/?api=1").valid,
    ).toBe(false);
  });

  it("extracts valid intent from dumpsys matching handler package and rejects wrong package", () => {
    const dumpsys = `
      ActivityRecord{abc u0 ${TEST_NAV_RECEIVER_PACKAGE}/.NavReceiverActivity t10}
      Intent { act=android.intent.action.VIEW dat=google.navigation:q=25.047924,121.517081&mode=d cmp=${TEST_NAV_RECEIVER_PACKAGE}/.NavReceiverActivity }
    `;
    expect(
      parseSchemeIntentCapture({
        dumpsysText: dumpsys,
        handlerPackage: TEST_NAV_RECEIVER_PACKAGE,
      }),
    ).toMatchObject({
      captured: true,
      source: "dumpsys_activity",
      coordinate: "25.047924,121.517081",
    });
    expect(
      parseSchemeIntentCapture({
        dumpsysText: dumpsys,
        handlerPackage: "com.other.unrelated.app",
      }).captured,
    ).toBe(false);
  });
});

describe("inspectAndroidMapHierarchy", () => {
  it("supports uiautomator XML and Maestro JSON and fails closed on empty/corrupt input", () => {
    expect(NO_KEY_HIERARCHY).toMatchObject({
      format: "uiautomator_xml",
      hasMapComponent: false,
      hasGoogleMapLabel: false,
      hasAppleMapLabel: false,
      hasNoMapPrompt: true,
      mapBounds: null,
    });
    expect(TEST_KEY_HIERARCHY).toMatchObject({
      format: "uiautomator_xml",
      hasMapComponent: true,
      hasMapAccessibilityNode: true,
      hasNativeMapClass: true,
      hasGoogleMapLabel: true,
      hasAppleMapLabel: false,
      hasNoMapPrompt: false,
      mapBounds: { left: 48, top: 450, right: 1032, bottom: 1170 },
    });

    const jsonTree = JSON.stringify({
      attributes: { text: "", bounds: "[0,0][1080,2400]" },
      children: [
        { attributes: { text: "Google 地圖", bounds: "[48,370][400,430]" } },
        {
          attributes: {
            accessibilityText: "停靠點地圖",
            bounds: "[48,450][1032,1170]",
          },
        },
      ],
    });
    expect(inspectAndroidMapHierarchy(jsonTree)).toMatchObject({
      format: "maestro_json",
      hasMapComponent: true,
      hasMapAccessibilityNode: true,
      hasGoogleMapLabel: true,
    });

    const jsonWithPreamble = `Checking device status...\n${jsonTree}`;
    expect(inspectAndroidMapHierarchy(jsonWithPreamble)).toMatchObject({
      format: "maestro_json",
      hasMapComponent: true,
      hasMapAccessibilityNode: true,
      hasGoogleMapLabel: true,
    });
    expect(
      inspectAndroidMapHierarchy("Checking device status...\n{not json"),
    ).toMatchObject({
      format: "invalid_json",
      nodeCount: 0,
      hasMapComponent: false,
    });

    expect(inspectAndroidMapHierarchy("")).toMatchObject({
      nodeCount: 0,
      hasMapComponent: false,
    });
    expect(inspectAndroidMapHierarchy("{not json")).toMatchObject({
      format: "invalid_json",
      nodeCount: 0,
      hasMapComponent: false,
    });
  });

  it("accepts Android Google Maps SDK Google Map accessibility node and rejects TextView spoofing", async () => {
    const { events } = await runFullHappyPath();

    const sdkMaestroJson = JSON.stringify({
      attributes: {
        class: "android.widget.FrameLayout",
        bounds: "[0,0][1080,2400]",
      },
      children: [
        {
          attributes: {
            class: "android.widget.TextView",
            text: "Google 地圖",
            bounds: "[126,835][954,877]",
          },
        },
        {
          attributes: {
            class: "android.widget.FrameLayout",
            bounds: "[126,904][954,1534]",
          },
          children: [
            {
              attributes: {
                class: "android.view.View",
                text: "",
                accessibilityText: "Google Map",
                bounds: "[126,904][954,1534]",
              },
            },
            {
              attributes: {
                class: "android.view.View",
                accessibilityText:
                  "1. 上車點. 台北市信義區市府路 45 號（模擬上車點）",
                bounds: "[260,1080][350,1190]",
              },
            },
            {
              attributes: {
                class: "android.view.View",
                accessibilityText:
                  "2. 下車點. 台北市中正區北平西路 3 號（模擬下車點）",
                bounds: "[700,1040][790,1150]",
              },
            },
          ],
        },
      ],
    });
    const sdkJsonReport = inspectAndroidMapHierarchy(sdkMaestroJson);
    const sdkJsonMarkers = analyzeAndroidMapMarkers({
      hierarchyText: sdkMaestroJson,
      hierarchyPath: "hierarchies/test_key.json",
    });
    expect(sdkJsonReport).toMatchObject({
      format: "maestro_json",
      hasMapComponent: true,
      hasMapAccessibilityNode: true,
      mapAccessibilityLabel: "Google Map",
      hasGoogleMapLabel: true,
      mapBounds: { left: 126, top: 904, right: 954, bottom: 1534 },
    });
    expect(sdkJsonMarkers).toMatchObject({
      method: "native_accessibility_node",
      pickupFound: true,
      dropoffFound: true,
      distinctMarkers: true,
      separated: true,
      passed: true,
    });
    expect(
      checkScenario("test_key_shows_google_map", events, {
        build: makeBuild(),
        hierarchies: { testKey: sdkJsonReport },
        markers: sdkJsonMarkers,
      }).passed,
    ).toBe(true);

    const sdkXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1080,2400]">
    <node index="0" text="Google 地圖" resource-id="" class="android.widget.TextView" content-desc="" bounds="[126,835][954,877]" />
    <node index="1" text="" resource-id="" class="android.view.View" content-desc="Google Map" bounds="[126,904][954,1534]" />
    <node index="2" text="" resource-id="" class="android.view.View" content-desc="1. 上車點. 台北市信義區市府路 45 號（模擬上車點）" bounds="[260,1080][350,1190]" />
    <node index="3" text="" resource-id="" class="android.view.View" content-desc="2. 下車點. 台北市中正區北平西路 3 號（模擬下車點）" bounds="[700,1040][790,1150]" />
  </node>
</hierarchy>`;
    const sdkXmlReport = inspectAndroidMapHierarchy(sdkXml);
    const sdkXmlMarkers = analyzeAndroidMapMarkers({
      hierarchyText: sdkXml,
      hierarchyPath: "hierarchies/test_key.xml",
    });
    expect(sdkXmlReport).toMatchObject({
      format: "uiautomator_xml",
      hasMapComponent: true,
      hasMapAccessibilityNode: true,
      mapAccessibilityLabel: "Google Map",
      hasGoogleMapLabel: true,
      mapBounds: { left: 126, top: 904, right: 954, bottom: 1534 },
    });
    expect(
      checkScenario("test_key_shows_google_map", events, {
        build: makeBuild(),
        hierarchies: { testKey: sdkXmlReport },
        markers: sdkXmlMarkers,
      }).passed,
    ).toBe(true);

    // Label only (no map view) must fail test_key_shows_google_map.
    const labelOnlyXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hierarchy rotation="0">
  <node index="0" text="Google 地圖" resource-id="" class="android.widget.TextView" content-desc="" bounds="[126,835][954,877]" />
</hierarchy>`;
    const labelOnlyReport = inspectAndroidMapHierarchy(labelOnlyXml);
    expect(labelOnlyReport.hasMapComponent).toBe(false);
    expect(
      checkScenario("test_key_shows_google_map", events, {
        build: makeBuild(),
        hierarchies: { testKey: labelOnlyReport },
      }).passed,
    ).toBe(false);

    // TextView with text="Google Map" or content-desc="Google Map" must NOT satisfy map node.
    const textSpoofXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hierarchy rotation="0">
  <node index="0" text="Google 地圖" resource-id="" class="android.widget.TextView" content-desc="" bounds="[126,835][954,877]" />
  <node index="1" text="Google Map" resource-id="" class="android.widget.TextView" content-desc="" bounds="[126,904][954,1534]" />
</hierarchy>`;
    const textSpoofReport = inspectAndroidMapHierarchy(textSpoofXml);
    expect(textSpoofReport).toMatchObject({
      hasMapAccessibilityNode: false,
      mapAccessibilityLabel: null,
      hasMapComponent: false,
    });
    expect(
      checkScenario("test_key_shows_google_map", events, {
        build: makeBuild(),
        hierarchies: { testKey: textSpoofReport },
      }).passed,
    ).toBe(false);

    const contentDescSpoofXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hierarchy rotation="0">
  <node index="0" text="Google 地圖" resource-id="" class="android.widget.TextView" content-desc="" bounds="[126,835][954,877]" />
  <node index="1" text="" resource-id="" class="android.widget.TextView" content-desc="Google Map" bounds="[126,904][954,1534]" />
</hierarchy>`;
    const contentDescSpoofReport =
      inspectAndroidMapHierarchy(contentDescSpoofXml);
    expect(contentDescSpoofReport).toMatchObject({
      hasMapAccessibilityNode: false,
      mapAccessibilityLabel: null,
      hasMapComponent: false,
    });
    expect(
      checkScenario("test_key_shows_google_map", events, {
        build: makeBuild(),
        hierarchies: { testKey: contentDescSpoofReport },
      }).passed,
    ).toBe(false);

    // no_key_trip_without_map must fail if a Google Map android.view.View appears.
    expect(
      checkScenario("no_key_trip_without_map", events, {
        build: makeBuild(),
        hierarchies: { noKey: sdkXmlReport },
      }).passed,
    ).toBe(false);
  });
});

describe("analyzeAndroidMapMarkers (DEV-3 two-marker verification)", () => {
  const MAP_ONLY_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][120,120]">
    <node index="0" text="Google 地圖" class="android.widget.TextView" bounds="[10,0][110,10]" />
    <node index="1" content-desc="Google Map" class="android.view.View" bounds="[10,10][110,110]" />
  </node>
</hierarchy>`;

  const ANDROID_1080_MAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="0" text="Google 地圖" class="android.widget.TextView" bounds="[126,835][954,877]" />
    <node index="1" content-desc="Google Map" class="android.view.View" bounds="[126,904][954,1534]" />
    <node index="2" class="android.widget.ImageView" bounds="[139,1463][297,1521]" />
  </node>
</hierarchy>`;

  it("passes via native_accessibility_node with distinct separated nodes and 64-hex hashes", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="0" text="Google 地圖" class="android.widget.TextView" bounds="[126,835][954,877]" />
    <node index="1" content-desc="Google Map" class="android.view.View" bounds="[126,904][954,1534]" />
    <node index="2" content-desc="1. 上車點" class="android.view.View" bounds="[260,1080][350,1190]" />
    <node index="3" content-desc="2. 下車點" class="android.view.View" bounds="[700,1040][790,1150]" />
  </node>
</hierarchy>`;
    const result = analyzeAndroidMapMarkers({
      hierarchyText: xml,
      hierarchyPath: "hierarchies/test_key.xml",
    });
    expect(result).toMatchObject({
      method: "native_accessibility_node",
      pickupFound: true,
      dropoffFound: true,
      distinctMarkers: true,
      separated: true,
      passed: true,
    });
    expect(result.pickup.source).toBe("native_accessibility_node");
    expect(result.pickup.evidencePath).toBe("hierarchies/test_key.xml");
    expect(result.pickup.evidenceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.dropoff.source).toBe("native_accessibility_node");
    expect(result.dropoff.evidencePath).toBe("hierarchies/test_key.xml");
    expect(result.dropoff.evidenceSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("falls back to screenshot_pin_analysis inside mapBounds using driver-trip-map colors and excluding watermark", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][120,120]">
    <node index="0" content-desc="Google Map" class="android.view.View" bounds="[10,10][110,110]" />
    <node index="1" class="android.widget.ImageView" bounds="[12,92][45,108]" />
  </node>
</hierarchy>`;
    const png = makeTestPng(120, 120, (x, y) => {
      // Google logo colors inside excluded ImageView (must be masked out).
      if (x >= 14 && x < 28 && y >= 94 && y < 106) return [234, 67, 53, 255];
      // Pickup emerald (#34D399) and dropoff red (#F87171) pins inside mapBounds.
      if (x >= 25 && x < 39 && y >= 30 && y < 44)
        return [0x34, 0xd3, 0x99, 255];
      if (x >= 75 && x < 89 && y >= 55 && y < 69)
        return [0xf8, 0x71, 0x71, 255];
      return [236, 233, 225, 255];
    });
    const result = analyzeAndroidMapMarkers({
      hierarchyText: xml,
      hierarchyPath: "hierarchies/test_key.xml",
      screenshotBuffer: png,
      screenshotPath: "screens/test_key_shows_google_map.png",
    });
    expect(result).toMatchObject({
      method: "screenshot_pin_analysis",
      pickupFound: true,
      dropoffFound: true,
      distinctMarkers: true,
      separated: true,
      passed: true,
    });
    expect(result.pickup.evidencePath).toBe(
      "screens/test_key_shows_google_map.png",
    );
    expect(result.pickup.evidenceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.dropoff.evidencePath).toBe(
      "screens/test_key_shows_google_map.png",
    );
    expect(result.dropoff.evidenceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.screenshotAnalysis?.excludedRegions?.length).toBe(1);
    expect((result.screenshotAnalysis?.excludedPixelCount ?? 0) > 0).toBe(true);
  });

  it("fails when map exists but only one marker is present (缺一標記)", async () => {
    const { events } = await runFullHappyPath();
    const pickupOnlyXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="0" text="Google 地圖" class="android.widget.TextView" bounds="[126,835][954,877]" />
    <node index="1" content-desc="Google Map" class="android.view.View" bounds="[126,904][954,1534]" />
    <node index="2" content-desc="1. 上車點" class="android.view.View" bounds="[260,1080][350,1190]" />
  </node>
</hierarchy>`;
    const dropoffOnlyXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="0" text="Google 地圖" class="android.widget.TextView" bounds="[126,835][954,877]" />
    <node index="1" content-desc="Google Map" class="android.view.View" bounds="[126,904][954,1534]" />
    <node index="2" content-desc="2. 下車點" class="android.view.View" bounds="[700,1040][790,1150]" />
  </node>
</hierarchy>`;

    const pickupOnlyMarkers = analyzeAndroidMapMarkers({
      hierarchyText: pickupOnlyXml,
      hierarchyPath: "hierarchies/test_key.xml",
    });
    expect(pickupOnlyMarkers.passed).toBe(false);
    expect(pickupOnlyMarkers.pickupFound).toBe(true);
    expect(pickupOnlyMarkers.dropoffFound).toBe(false);
    expect(
      checkScenario("test_key_shows_google_map", events, {
        build: makeBuild(),
        hierarchies: { testKey: inspectAndroidMapHierarchy(pickupOnlyXml) },
        markers: pickupOnlyMarkers,
      }).passed,
    ).toBe(false);

    const dropoffOnlyMarkers = analyzeAndroidMapMarkers({
      hierarchyText: dropoffOnlyXml,
      hierarchyPath: "hierarchies/test_key.xml",
    });
    expect(dropoffOnlyMarkers.passed).toBe(false);
    expect(dropoffOnlyMarkers.pickupFound).toBe(false);
    expect(dropoffOnlyMarkers.dropoffFound).toBe(true);

    // Screenshot with pickup pin only and dropoff pin only.
    const pickupOnlyPng = makeTestPng(120, 120, (x, y) => {
      if (x >= 25 && x < 39 && y >= 30 && y < 44)
        return [0x34, 0xd3, 0x99, 255];
      return [236, 233, 225, 255];
    });
    const dropoffOnlyPng = makeTestPng(120, 120, (x, y) => {
      if (x >= 75 && x < 89 && y >= 55 && y < 69)
        return [0xf8, 0x71, 0x71, 255];
      return [236, 233, 225, 255];
    });
    expect(
      analyzeAndroidMapMarkers({
        hierarchyText: MAP_ONLY_XML,
        screenshotBuffer: pickupOnlyPng,
      }),
    ).toMatchObject({ passed: false, pickupFound: true, dropoffFound: false });
    expect(
      analyzeAndroidMapMarkers({
        hierarchyText: MAP_ONLY_XML,
        screenshotBuffer: dropoffOnlyPng,
      }),
    ).toMatchObject({ passed: false, pickupFound: false, dropoffFound: true });
  });

  it("fails when same marker is double-counted or markers overlap (同一標記重複計數)", () => {
    // Single native node containing both marker labels.
    const singleNodeBothLabelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="0" content-desc="Google Map" class="android.view.View" bounds="[126,904][954,1534]" />
    <node index="1" content-desc="1. 上車點 2. 下車點" class="android.view.View" bounds="[260,1080][350,1190]" />
  </node>
</hierarchy>`;
    const singleNodeResult = analyzeAndroidMapMarkers({
      hierarchyText: singleNodeBothLabelsXml,
      hierarchyPath: "hierarchies/test_key.xml",
    });
    expect(singleNodeResult.passed).toBe(false);
    expect(singleNodeResult.distinctMarkers).toBe(false);
    expect(
      singleNodeResult.problems.some((p) => p.includes("double-counting")),
    ).toBe(true);

    // Two distinct native nodes overlapping at the same center.
    const overlappingNodesXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="0" content-desc="Google Map" class="android.view.View" bounds="[126,904][954,1534]" />
    <node index="1" content-desc="1. 上車點" class="android.view.View" bounds="[400,1100][490,1210]" />
    <node index="2" content-desc="2. 下車點" class="android.view.View" bounds="[405,1102][495,1212]" />
  </node>
</hierarchy>`;
    const overlapNodesResult = analyzeAndroidMapMarkers({
      hierarchyText: overlappingNodesXml,
      hierarchyPath: "hierarchies/test_key.xml",
    });
    expect(overlapNodesResult.passed).toBe(false);
    expect(overlapNodesResult.separated).toBe(false);
    expect(overlapNodesResult.problems.some((p) => p.includes("overlap"))).toBe(
      true,
    );

    // Two overlapping color clusters in screenshot (< minSeparationPx = 12).
    const overlappingPng = makeTestPng(120, 120, (x, y) => {
      if (x >= 40 && x < 52 && y >= 40 && y < 52)
        return [0x34, 0xd3, 0x99, 255];
      if (x >= 40 && x < 52 && y >= 52 && y < 62)
        return [0xf8, 0x71, 0x71, 255];
      return [236, 233, 225, 255];
    });
    const overlapPngResult = analyzeAndroidMapMarkers({
      hierarchyText: MAP_ONLY_XML,
      screenshotBuffer: overlappingPng,
    });
    expect(overlapPngResult.passed).toBe(false);
    expect(overlapPngResult.separated).toBe(false);
  });

  it("ignores outside-map colors, TextView/Button/pinRow spoofing, and Google watermark logo (地圖外同色圖案)", () => {
    // Huge green & red UI badges outside mapBounds (like 即時/SOS), blank map inside.
    const outsideColorsPng = makeTestPng(120, 120, (x, y) => {
      if (x >= 0 && x < 40 && y >= 0 && y < 10) return [0x34, 0xd3, 0x99, 255];
      if (x >= 70 && x < 120 && y >= 0 && y < 10)
        return [0xf8, 0x71, 0x71, 255];
      return [236, 233, 225, 255];
    });
    expect(
      analyzeAndroidMapMarkers({
        hierarchyText: MAP_ONLY_XML,
        screenshotBuffer: outsideColorsPng,
      }),
    ).toMatchObject({
      method: "not_observed",
      pickupFound: false,
      dropoffFound: false,
      passed: false,
    });

    // Labels outside mapBounds, on TextView/Button, or in pinRow colon format must fail.
    const spoofedLabelsXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="0" content-desc="Google Map" class="android.view.View" bounds="[126,904][954,1534]" />
    <node index="1" content-desc="1. 上車點" class="android.view.View" bounds="[100,200][300,300]" />
    <node index="2" content-desc="2. 下車點" class="android.widget.TextView" bounds="[700,1040][790,1150]" />
    <node index="3" content-desc="1. 上車點" class="android.widget.Button" bounds="[260,1080][350,1190]" />
    <node index="4" content-desc="1. 上車點: 25.033964, 121.564468" class="android.view.View" bounds="[260,1100][350,1200]" />
    <node index="5" content-desc="2. 下車點: 25.047924, 121.517081" class="android.view.View" bounds="[700,1100][790,1200]" />
  </node>
</hierarchy>`;
    expect(
      analyzeAndroidMapMarkers({ hierarchyText: spoofedLabelsXml }),
    ).toMatchObject({
      method: "not_observed",
      pickupFound: false,
      dropoffFound: false,
      passed: false,
    });

    // 1080x2400 Google watermark logo size red+green pixels (both with and without ImageView exclusion).
    const logoOnly1080Png = makeTestPng(1080, 2400, (x, y) => {
      // Simulate Google 'o'/'e' red clusters (~20x20, 400px) and 'l' green bar (~5x36, 180px)
      if (x >= 180 && x < 200 && y >= 1480 && y < 1500)
        return [234, 67, 53, 255];
      if (x >= 210 && x < 230 && y >= 1480 && y < 1500)
        return [234, 67, 53, 255];
      if (x >= 250 && x < 255 && y >= 1475 && y < 1511)
        return [52, 168, 83, 255];
      return [236, 233, 225, 255];
    });
    expect(
      analyzeAndroidMapMarkers({
        hierarchyText: ANDROID_1080_MAP_XML,
        screenshotBuffer: logoOnly1080Png,
      }),
    ).toMatchObject({
      method: "not_observed",
      pickupFound: false,
      dropoffFound: false,
      passed: false,
    });

    const androidMapNoImageViewXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="0" content-desc="Google Map" class="android.view.View" bounds="[126,904][954,1534]" />
  </node>
</hierarchy>`;
    expect(
      analyzeAndroidMapMarkers({
        hierarchyText: androidMapNoImageViewXml,
        screenshotBuffer: logoOnly1080Png,
      }),
    ).toMatchObject({
      method: "not_observed",
      pickupFound: false,
      dropoffFound: false,
      passed: false,
    });
  });

  it("fails closed when screenshot/hierarchy evidence is missing or receipt markers lack hashes (缺少畫面證據)", async () => {
    const { events } = await runFullHappyPath();

    expect(
      analyzeAndroidMapMarkers({
        hierarchyText: MAP_ONLY_XML,
        screenshotBuffer: null,
      }),
    ).toMatchObject({
      method: "not_observed",
      passed: false,
      screenshotAnalysis: { skipped: true, reason: "missing_screenshot" },
    });

    expect(
      analyzeAndroidMapMarkers({
        hierarchyText: MAP_ONLY_XML,
        screenshotBuffer: Buffer.from("not-a-valid-png"),
      }),
    ).toMatchObject({
      method: "not_observed",
      passed: false,
      screenshotAnalysis: { skipped: true, reason: "invalid_screenshot_png" },
    });

    expect(
      analyzeAndroidMapMarkers({
        hierarchyText: "",
        screenshotBuffer: makeTestPng(120, 120, () => [0x34, 0xd3, 0x99, 255]),
      }),
    ).toMatchObject({
      method: "not_observed",
      passed: false,
      screenshotAnalysis: { skipped: true, reason: "missing_hierarchy" },
    });

    // Missing markers object in checkScenario must fail.
    expect(
      checkScenario("test_key_shows_google_map", events, {
        build: makeBuild(),
        hierarchies: { testKey: TEST_KEY_HIERARCHY },
        markers: null,
      }).passed,
    ).toBe(false);

    // Invalid evidenceSha256 must fail even if flags say true.
    const badHashMarkers: MarkerVerificationReport = {
      ...TEST_KEY_MARKERS,
      pickup: { ...TEST_KEY_MARKERS.pickup, evidenceSha256: null },
    };
    expect(
      checkScenario("test_key_shows_google_map", events, {
        build: makeBuild(),
        hierarchies: { testKey: TEST_KEY_HIERARCHY },
        markers: badHashMarkers,
      }).passed,
    ).toBe(false);

    // Receipt fails when markers fail, and retains all 5 unverified flags.
    const failedReceipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: TEST_KEY_HIERARCHY,
      },
      markers: null,
    });
    expect(failedReceipt.passed).toBe(false);
    expect(failedReceipt.markers.passed).toBe(false);
    expect(failedReceipt.markerVerificationStatus).toBe("failed");
    expect(failedReceipt.notVerified).toEqual({
      physicalDevice: "unverified",
      releaseSigning: "unverified",
      realGoogleMapsKey: "unverified",
      googleMapsTiles: "unverified",
      realGoogleMaps: "unverified",
    });
  });
});

describe("Google Maps logcat diagnostics and synthetic-key auth limitation contract", () => {
  const RUN_51881031998_LOGCAT = [
    "12-26 02:27:26.040 15060 15060 I Google Maps Android API: Google Play services package version: 231818047",
    "12-26 02:27:26.040 15060 15060 I Google Maps Android API: Google Play services maps renderer version(legacy): 203115000",
    "12-26 02:27:26.288 15060 15060 D MapsInitializer: loadedRenderer: LEGACY",
    "12-26 02:27:26.288 15060 15060 D AirMapRenderer: LEGACY",
    "12-26 02:27:27.762 15060 15188 E Google Maps Android API: Authorization failure.  Please see https://developers.google.com/maps/documentation/android-api/start for how to correctly set up the map.",
    "12-26 02:27:27.763 15060 15188 E Google Maps Android API: \tAPI Key: SIMULATED-NON-REAL-ANDROID-MAPS-KEY-DO-NOT-USE",
    "12-26 02:27:27.763 15060 15188 E Google Maps Android API: \tAndroid Application (<cert_fingerprint>;<package_name>): 5E:8F:16:06:2E:A3:CD:2C:4A:0D:54:78:76:BA:A6:F3:8C:AB:F6:25;com.cctechsupport.drts.driver",
    "12-26 02:27:33.627 14918 15206 I Maestro : Skipping invisible child: Google Maps Android API: Authorization failure API Key: SIMULATED-NON-REAL-ANDROID-MAPS-KEY-DO-NOT-USE",
    "12-26 02:27:33.628 15060 15188 E Google Maps Android API: Authorization: Bearer secret-should-not-appear",
  ].join("\n");

  const BLANK_BEIGE_PNG = makeTestPng(200, 200, () => [236, 233, 225, 255]);
  const MAP_ONLY_XML = `<hierarchy rotation="0">
    <node index="0" class="android.widget.FrameLayout" bounds="[0,0][200,200]">
      <node index="0" class="android.widget.TextView" text="Google 地圖" bounds="[10,10][190,30]" />
      <node index="1" class="android.view.View" content-desc="Google Map" bounds="[10,40][190,190]" />
    </node>
  </hierarchy>`;
  const MAP_ONLY_HIERARCHY = inspectAndroidMapHierarchy(MAP_ONLY_XML);

  const expectedSha256 = (data: string | Buffer) =>
    createHash("sha256").update(data).digest("hex");

  it("parses run-51881031998 logcat diagnostics, ignores Maestro noise, redacts secrets, and rejects AIza keys", () => {
    const diag = inspectGoogleMapsLogcat(RUN_51881031998_LOGCAT, {
      logcatPath: "hierarchies/test_key-map-logcat.txt",
    });
    expect(diag).toMatchObject({
      present: true,
      path: "hierarchies/test_key-map-logcat.txt",
      sha256: expectedSha256(RUN_51881031998_LOGCAT),
      authorizationFailure: true,
      matchedSyntheticKey: true,
      renderer: "LEGACY",
      gmsPackageVersion: "231818047",
      mapsRendererVersion: "203115000",
    });
    expect(diag.matchedLines.some((line) => line.includes("Maestro"))).toBe(
      false,
    );
    expect(diag.matchedLines.some((line) => line.includes("Bearer "))).toBe(
      false,
    );

    // Rejects any real-looking AIza key even if logcat mentions it.
    const aizaLogcat =
      "E Google Maps Android API: Authorization failure.\nE Google Maps Android API: \tAPI Key: AIzaSyFAKEEXAMPLEKEY000000000000000000";
    expect(
      inspectGoogleMapsLogcat(aizaLogcat, {
        expectedSyntheticKey: "AIzaSyFAKEEXAMPLEKEY000000000000000000",
      }).matchedSyntheticKey,
    ).toBe(false);

    // Maestro-only noise does not count as auth failure.
    const maestroOnly =
      "I Maestro : Skipping invisible child: Google Maps Android API: Authorization failure API Key: SIMULATED-NON-REAL-ANDROID-MAPS-KEY-DO-NOT-USE";
    expect(inspectGoogleMapsLogcat(maestroOnly)).toMatchObject({
      authorizationFailure: false,
      matchedSyntheticKey: false,
    });

    expect(inspectGoogleMapsLogcat("")).toMatchObject({
      present: false,
      sha256: null,
      authorizationFailure: false,
      matchedSyntheticKey: false,
      renderer: null,
      gmsPackageVersion: null,
      mapsRendererVersion: null,
      matchedLines: [],
    });
  });

  it("populates per-marker inspectedEvidence hashes even when markers are unobserved and records synthetic-key auth failure cause", () => {
    const markers = analyzeAndroidMapMarkers({
      hierarchyText: MAP_ONLY_XML,
      hierarchyPath: "hierarchies/test_key.xml",
      screenshotBuffer: BLANK_BEIGE_PNG,
      screenshotPath: "screens/test_key_shows_google_map.png",
      logcatText: RUN_51881031998_LOGCAT,
      logcatPath: "hierarchies/test_key-map-logcat.txt",
    });
    expect(markers.passed).toBe(false);
    expect(markers.method).toBe("not_observed");
    expect(markers.unobservedCause).toBe(
      "synthetic_key_google_maps_authorization_failure",
    );
    const expectedEvidence = {
      hierarchy: {
        path: "hierarchies/test_key.xml",
        sha256: expectedSha256(MAP_ONLY_XML),
      },
      screenshot: {
        path: "screens/test_key_shows_google_map.png",
        sha256: expectedSha256(BLANK_BEIGE_PNG),
      },
      logcat: {
        path: "hierarchies/test_key-map-logcat.txt",
        sha256: expectedSha256(RUN_51881031998_LOGCAT),
      },
    };
    expect(markers.evidenceFiles).toEqual(expectedEvidence);
    expect(markers.pickup).toMatchObject({
      found: false,
      status: "not_observed",
      source: "none",
      evidencePath: null,
      evidenceSha256: null,
      inspectedEvidence: expectedEvidence,
    });
    expect(markers.dropoff).toMatchObject({
      found: false,
      status: "not_observed",
      source: "none",
      evidencePath: null,
      evidenceSha256: null,
      inspectedEvidence: expectedEvidence,
    });

    // Without auth failure logcat, cause must NOT claim auth failure.
    const noAuthMarkers = analyzeAndroidMapMarkers({
      hierarchyText: MAP_ONLY_XML,
      hierarchyPath: "hierarchies/test_key.xml",
      screenshotBuffer: BLANK_BEIGE_PNG,
      screenshotPath: "screens/test_key_shows_google_map.png",
      logcatText: "",
    });
    expect(noAuthMarkers.passed).toBe(false);
    expect(noAuthMarkers.unobservedCause).toBe(
      "unobserved_without_auth_failure",
    );
  });

  it("enforces all 8 strict conditions in isKnownSyntheticKeyAuthLimitation", async () => {
    const { events } = await runFullHappyPath();
    const authMarkers = analyzeAndroidMapMarkers({
      hierarchyText: MAP_ONLY_XML,
      hierarchyPath: "hierarchies/test_key.xml",
      screenshotBuffer: BLANK_BEIGE_PNG,
      screenshotPath: "screens/test_key_shows_google_map.png",
      logcatText: RUN_51881031998_LOGCAT,
      logcatPath: "hierarchies/test_key-map-logcat.txt",
    });

    const validLimitationReceipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: MAP_ONLY_HIERARCHY,
      },
      markers: authMarkers,
    });

    // Positive: receipt.passed, markers.passed, and scenario 6 passed MUST stay false!
    expect(validLimitationReceipt.passed).toBe(false);
    expect(validLimitationReceipt.markers.passed).toBe(false);
    const s6 = validLimitationReceipt.scenarios.find(
      (s) => s.scenario === "test_key_shows_google_map",
    );
    expect(s6).toMatchObject({
      passed: false,
      screen: "passed",
      server: "failed",
      mapComponentPassed: true,
      markerVerificationPassed: false,
    });
    expect(validLimitationReceipt.markerVerificationStatus).toBe(
      "unobserved_synthetic_key_auth_failure",
    );
    expect(isKnownSyntheticKeyAuthLimitation(validLimitationReceipt)).toBe(
      true,
    );

    // Negative 1: 1-of-2 marker found even with auth failure in logcat.
    const oneMarkerXml = `<hierarchy rotation="0">
      <node index="0" class="android.widget.FrameLayout" bounds="[0,0][200,200]">
        <node index="0" class="android.widget.TextView" text="Google 地圖" bounds="[10,10][190,30]" />
        <node index="1" class="android.view.View" content-desc="Google Map" bounds="[10,40][190,190]">
          <node index="0" class="android.view.View" content-desc="1. 上車點" bounds="[30,60][70,110]" />
        </node>
      </node>
    </hierarchy>`;
    const oneMarkerReceipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: inspectAndroidMapHierarchy(oneMarkerXml),
      },
      markers: analyzeAndroidMapMarkers({
        hierarchyText: oneMarkerXml,
        hierarchyPath: "hierarchies/test_key.xml",
        screenshotBuffer: BLANK_BEIGE_PNG,
        screenshotPath: "screens/test_key_shows_google_map.png",
        logcatText: RUN_51881031998_LOGCAT,
        logcatPath: "hierarchies/test_key-map-logcat.txt",
      }),
    });
    expect(oneMarkerReceipt.markers.pickupFound).toBe(true);
    expect(oneMarkerReceipt.markers.dropoffFound).toBe(false);
    expect(oneMarkerReceipt.markerVerificationStatus).toBe("failed");
    expect(isKnownSyntheticKeyAuthLimitation(oneMarkerReceipt)).toBe(false);

    // Negative 2: missing screenshot evidence.
    const noScreenReceipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: MAP_ONLY_HIERARCHY,
      },
      markers: analyzeAndroidMapMarkers({
        hierarchyText: MAP_ONLY_XML,
        hierarchyPath: "hierarchies/test_key.xml",
        screenshotBuffer: null,
        logcatText: RUN_51881031998_LOGCAT,
        logcatPath: "hierarchies/test_key-map-logcat.txt",
      }),
    });
    expect(noScreenReceipt.markerVerificationStatus).toBe("failed");
    expect(isKnownSyntheticKeyAuthLimitation(noScreenReceipt)).toBe(false);

    // Negative 3: missing hierarchy evidence.
    const noHierarchyReceipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: MAP_ONLY_HIERARCHY,
      },
      markers: analyzeAndroidMapMarkers({
        hierarchyText: "",
        screenshotBuffer: BLANK_BEIGE_PNG,
        screenshotPath: "screens/test_key_shows_google_map.png",
        logcatText: RUN_51881031998_LOGCAT,
        logcatPath: "hierarchies/test_key-map-logcat.txt",
      }),
    });
    expect(noHierarchyReceipt.markerVerificationStatus).toBe("failed");
    expect(isKnownSyntheticKeyAuthLimitation(noHierarchyReceipt)).toBe(false);

    // Negative 4: missing Authorization failure or logcat hash.
    const noAuthReceipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: MAP_ONLY_HIERARCHY,
      },
      markers: analyzeAndroidMapMarkers({
        hierarchyText: MAP_ONLY_XML,
        hierarchyPath: "hierarchies/test_key.xml",
        screenshotBuffer: BLANK_BEIGE_PNG,
        screenshotPath: "screens/test_key_shows_google_map.png",
        logcatText:
          "I Google Maps Android API: Google Play services client version: 18020000",
        logcatPath: "hierarchies/test_key-map-logcat.txt",
      }),
    });
    expect(noAuthReceipt.markerVerificationStatus).toBe("failed");
    expect(isKnownSyntheticKeyAuthLimitation(noAuthReceipt)).toBe(false);

    const noLogcatShaReceipt: Receipt = {
      ...validLimitationReceipt,
      markers: {
        ...validLimitationReceipt.markers,
        googleMapsDiagnostic: {
          ...validLimitationReceipt.markers.googleMapsDiagnostic,
          sha256: null,
        },
      },
    };
    expect(isKnownSyntheticKeyAuthLimitation(noLogcatShaReceipt)).toBe(false);

    // Negative 5: any Scenario 1-5 failed.
    const s1FailedReceipt = buildReceipt({
      build: makeBuild(),
      ui: { ...makeAllPassedUi(), driver_register_and_open_trip: "failed" },
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: MAP_ONLY_HIERARCHY,
      },
      markers: authMarkers,
    });
    expect(s1FailedReceipt.markerVerificationStatus).toBe("failed");
    expect(isKnownSyntheticKeyAuthLimitation(s1FailedReceipt)).toBe(false);

    // Negative 6: Scenario 6 map component missing.
    const noMapReceipt = buildReceipt({
      build: makeBuild(),
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: NO_KEY_HIERARCHY,
      },
      markers: authMarkers,
    });
    expect(noMapReceipt.markerVerificationStatus).toBe("failed");
    expect(isKnownSyntheticKeyAuthLimitation(noMapReceipt)).toBe(false);

    // Negative 7: non-synthetic key mode.
    const nonSyntheticBuild = makeBuild({
      builds: {
        ...(makeBuild().builds as Record<string, unknown>),
        testKey: {
          ...(makeBuild().builds as Record<string, Record<string, unknown>>)
            .testKey,
          googleMapsKeyMode: "real_key",
        },
      },
    });
    const nonSyntheticReceipt = buildReceipt({
      build: nonSyntheticBuild,
      ui: makeAllPassedUi(),
      events,
      hierarchies: {
        noKey: NO_KEY_HIERARCHY,
        testKey: MAP_ONLY_HIERARCHY,
      },
      markers: authMarkers,
    });
    expect(nonSyntheticReceipt.markerVerificationStatus).toBe("failed");
    expect(isKnownSyntheticKeyAuthLimitation(nonSyntheticReceipt)).toBe(false);
  });

  it("controls receipt CLI exit code strictly with --allow-synthetic-key-auth-unobserved", async () => {
    const { events } = await runFullHappyPath();
    const serviceScript = path.join(
      ROOT,
      "tests/e2e/driver-native-android-trip-map/local-service.mjs",
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), "driver-android-receipt-"));
    try {
      const buildFile = path.join(tmpDir, "build.json");
      const screenFile = path.join(tmpDir, "screen-results.tsv");
      const eventsFile = path.join(tmpDir, "requests.json");
      const noKeyFile = path.join(tmpDir, "no_key-report.json");
      const testKeyFile = path.join(tmpDir, "test_key-report.json");
      const receiptFile = path.join(tmpDir, "receipt.json");
      const authMarkersFile = path.join(tmpDir, "markers-auth.json");
      const oneMarkerFile = path.join(tmpDir, "markers-one.json");
      const noAuthMarkersFile = path.join(tmpDir, "markers-no-auth.json");

      writeFileSync(buildFile, JSON.stringify(makeBuild()));
      writeFileSync(
        screenFile,
        Object.entries(makeAllPassedUi())
          .map(([k, v]) => `${k}\t${v}`)
          .join("\n") + "\n",
      );
      writeFileSync(eventsFile, JSON.stringify(events));
      writeFileSync(noKeyFile, JSON.stringify(NO_KEY_HIERARCHY));
      writeFileSync(testKeyFile, JSON.stringify(MAP_ONLY_HIERARCHY));

      const authMarkers = analyzeAndroidMapMarkers({
        hierarchyText: MAP_ONLY_XML,
        hierarchyPath: "hierarchies/test_key.xml",
        screenshotBuffer: BLANK_BEIGE_PNG,
        screenshotPath: "screens/test_key_shows_google_map.png",
        logcatText: RUN_51881031998_LOGCAT,
        logcatPath: "hierarchies/test_key-map-logcat.txt",
      });
      writeFileSync(authMarkersFile, JSON.stringify(authMarkers));

      const oneMarkerXml = `<hierarchy rotation="0">
        <node index="0" class="android.widget.FrameLayout" bounds="[0,0][200,200]">
          <node index="0" class="android.widget.TextView" text="Google 地圖" bounds="[10,10][190,30]" />
          <node index="1" class="android.view.View" content-desc="Google Map" bounds="[10,40][190,190]">
            <node index="0" class="android.view.View" content-desc="1. 上車點" bounds="[30,60][70,110]" />
          </node>
        </node>
      </hierarchy>`;
      writeFileSync(
        oneMarkerFile,
        JSON.stringify(
          analyzeAndroidMapMarkers({
            hierarchyText: oneMarkerXml,
            hierarchyPath: "hierarchies/test_key.xml",
            screenshotBuffer: BLANK_BEIGE_PNG,
            screenshotPath: "screens/test_key_shows_google_map.png",
            logcatText: RUN_51881031998_LOGCAT,
            logcatPath: "hierarchies/test_key-map-logcat.txt",
          }),
        ),
      );
      writeFileSync(
        noAuthMarkersFile,
        JSON.stringify(
          analyzeAndroidMapMarkers({
            hierarchyText: MAP_ONLY_XML,
            hierarchyPath: "hierarchies/test_key.xml",
            screenshotBuffer: BLANK_BEIGE_PNG,
            screenshotPath: "screens/test_key_shows_google_map.png",
            logcatText: "",
          }),
        ),
      );

      // Default (without flag): MUST exit 1.
      const defaultRes = spawnSync(
        process.execPath,
        [
          serviceScript,
          "receipt",
          buildFile,
          screenFile,
          eventsFile,
          noKeyFile,
          testKeyFile,
          receiptFile,
          authMarkersFile,
        ],
        { encoding: "utf8" },
      );
      expect(defaultRes.status).toBe(1);

      // With flag on proven synthetic-key auth failure: exits 0 while receipt.passed stays false.
      const allowedRes = spawnSync(
        process.execPath,
        [
          serviceScript,
          "receipt",
          "--allow-synthetic-key-auth-unobserved",
          buildFile,
          screenFile,
          eventsFile,
          noKeyFile,
          testKeyFile,
          receiptFile,
          authMarkersFile,
        ],
        { encoding: "utf8" },
      );
      expect(allowedRes.status).toBe(0);
      expect(allowedRes.stdout).toContain(
        "MISSING EVIDENCE (synthetic key auth failure)",
      );
      const writtenReceipt = JSON.parse(
        readFileSync(receiptFile, "utf8"),
      ) as Receipt;
      expect(writtenReceipt.passed).toBe(false);
      expect(writtenReceipt.markers.passed).toBe(false);
      expect(writtenReceipt.markerVerificationStatus).toBe(
        "unobserved_synthetic_key_auth_failure",
      );

      // With flag on 1-of-2 marker missing: MUST STILL exit 1.
      const oneRes = spawnSync(
        process.execPath,
        [
          serviceScript,
          "receipt",
          "--allow-synthetic-key-auth-unobserved",
          buildFile,
          screenFile,
          eventsFile,
          noKeyFile,
          testKeyFile,
          receiptFile,
          oneMarkerFile,
        ],
        { encoding: "utf8" },
      );
      expect(oneRes.status).toBe(1);

      // With flag when logcat auth failure is absent: MUST STILL exit 1.
      const noAuthRes = spawnSync(
        process.execPath,
        [
          serviceScript,
          "receipt",
          "--allow-synthetic-key-auth-unobserved",
          buildFile,
          screenFile,
          eventsFile,
          noKeyFile,
          testKeyFile,
          receiptFile,
          noAuthMarkersFile,
        ],
        { encoding: "utf8" },
      );
      expect(noAuthRes.status).toBe(1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("structural guardrails for workflow, script, flow, and README", () => {
  const workflowRel = ".github/workflows/driver-android-trip-map-emulator.yml";
  const scriptRel = "tests/e2e/driver-native-android-trip-map/run-emulator.sh";
  const flowRel = "tests/e2e/driver-native-android-trip-map/trip-map-flow.yaml";
  const readmeRel = "tests/e2e/driver-native-android-trip-map/README.md";

  it("checks syntax and key invariants when files are present", () => {
    if (existsSync(path.join(ROOT, scriptRel))) {
      execFileSync("bash", ["-n", scriptRel], { cwd: ROOT });
      const script = readRepo(scriptRel);
      const nonCommentScript = script
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
      expect(script).toContain("pax-native-android-return/run-emulator.sh");
      expect(nonCommentScript).not.toContain("expo prebuild");
      expect(script).toContain("AIza*");
      expect(script).toContain("check_host_names()");
      expect(script).toContain("pidof zygote64");
      expect(script).toContain("PPid:");
      expect(script).toContain(
        'cmp \\"\\$seen/hosts\\" \\"$PHONE_FILES/hosts\\"',
      );
      expect(script).toContain("app-no-key.apk");
      expect(script).toContain("app-test-key.apk");
      expect(script).toContain("inspect-resources.txt");
      expect(script).toContain("inspect-manifest.txt");
      expect(script).toContain("inspect-markers");
      expect(script).toContain("markers.json");
      expect(script).toContain("test_key-map-logcat.txt");
      expect(script).toContain("Skipping invisible child");
      expect(script).toContain('"$test_key_logcat"');
      expect(script).toContain("--allow-synthetic-key-auth-unobserved");
      expect(script).not.toContain('node - "$resources"');
    }
    if (existsSync(path.join(ROOT, workflowRel))) {
      const workflow = readRepo(workflowRel);
      expect(workflow).toContain("!github.event.repository.private");
      expect(workflow).toContain("contents: read");
      expect(workflow).toContain("ubuntu-24.04");
      expect(workflow).not.toMatch(/uses:\s+[^@\s]+@v\d+/);
    }
    if (existsSync(path.join(ROOT, flowRel))) {
      const flow = readRepo(flowRel);
      expect(flow).toContain("用 Google 導航到上車點");
      expect(flow).toContain("用系統導航到上車點");
      expect(flow).toContain("用 Google 導航到下車點");
      expect(flow).toContain("用系統導航到下車點");
      expect(flow).toContain(".*Google 導航.*");
      expect(flow).toContain(".*系統導航.*");
      expect(flow).toContain("Google Map|停靠點地圖");
      expect(flow).toContain("assertNotVisible: Google Map");
      expect(flow).toContain("marker_pickup_a11y");
      expect(flow).toContain("marker_dropoff_a11y");
    }
    if (existsSync(path.join(ROOT, readmeRel))) {
      const readme = readRepo(readmeRel);
      expect(readme).toContain(TASK_ID);
      expect(readme).toContain(PARENT_TASK_ID);
      expect(readme).toContain(BASELINE_ORIGIN_DEV_SHA);
      expect(readme).toContain("ad60ad3705c43ca1c2229b8c24e29a3d534655b7");
      expect(readme).toContain("run-51776470608");
      expect(readme).toContain("51881031998");
      expect(readme).toContain("unobserved_synthetic_key_auth_failure");
      expect(readme).toContain("unverified");
    }
  });
});
