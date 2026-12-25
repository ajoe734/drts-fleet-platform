/**
 * Local stand-in for everything outside the driver App in the Android
 * emulator check: device registration, feature flags, identity context,
 * platform presence, driver tasks, task views, owned order details, task
 * depart action, location heartbeats, and the simulated Google Maps web
 * navigation target (www.google.com/maps/dir/). It also parses Android
 * google.navigation: intent captures and UI hierarchies (uiautomator XML or
 * Maestro JSON), checks every scenario with strict tap bracketing, and writes
 * receipt.json.
 *
 * Everything is synthetic. Zero external npm dependencies: runs under bare Node
 * on the Linux runner. Shared fixtures and refused hosts are imported from
 * ../driver-native-ios-map/local-service.mjs without modifying that file.
 * No tokens, registration codes, or phone numbers are recorded in events or
 * receipts.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";
import {
  FIXTURES,
  REFUSED_HOSTS,
  SIM_DRIVER,
} from "../driver-native-ios-map/local-service.mjs";

export { FIXTURES, REFUSED_HOSTS, SIM_DRIVER };

export const TASK_ID = "DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-DEV-2";
export const PARENT_TASK_ID = "DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123";
export const BASELINE_ORIGIN_DEV_SHA =
  "c471722cf8313b5fd69dc5f52bb22fb20e1e4039";
export const REQUIRED_ANCESTOR_SHAS = Object.freeze([
  "897540401c6ec0c6f245bce4bf05b276bc19fa97",
  "4e0fce4b9ed494d1f464df6245fc6531e2a43dd2",
]);

export const TEST_GOOGLE_MAPS_KEY =
  "SIMULATED-NON-REAL-ANDROID-MAPS-KEY-DO-NOT-USE";
export const TEST_NAV_RECEIVER_PACKAGE =
  "com.cctechsupport.drts.test.navreceiver";

export const HOSTS = Object.freeze({
  api: "api.driver-android-map.test",
  googleNav: "www.google.com",
});
/** API host served with the system-store CA (app-server.pem). */
export const API_HOSTS = Object.freeze([HOSTS.api]);
/** Browser host served with the user CA (browser-server.pem) via SNI. */
export const BROWSER_HOSTS = Object.freeze([HOSTS.googleNav]);
/** All host names mapped to the runner inside the emulator and TLS cert SANs. */
export const ALL_HOSTS = Object.freeze([
  HOSTS.api,
  HOSTS.googleNav,
  ...REFUSED_HOSTS,
]);

export const EXPECTED_COORDINATES = Object.freeze({
  pickup: `${FIXTURES.withCoords.pickup.lat},${FIXTURES.withCoords.pickup.lng}`,
  dropoff: `${FIXTURES.withCoords.dropoff.lat},${FIXTURES.withCoords.dropoff.lng}`,
});

export const NAVIGATION_TARGETS = Object.freeze([
  Object.freeze({
    key: "pickup_google",
    stop: "pickup",
    provider: "google",
    coordinate: EXPECTED_COORDINATES.pickup,
    expectedLat: FIXTURES.withCoords.pickup.lat,
    expectedLng: FIXTURES.withCoords.pickup.lng,
  }),
  Object.freeze({
    key: "pickup_system",
    stop: "pickup",
    provider: "system",
    coordinate: EXPECTED_COORDINATES.pickup,
    expectedLat: FIXTURES.withCoords.pickup.lat,
    expectedLng: FIXTURES.withCoords.pickup.lng,
  }),
  Object.freeze({
    key: "dropoff_google",
    stop: "dropoff",
    provider: "google",
    coordinate: EXPECTED_COORDINATES.dropoff,
    expectedLat: FIXTURES.withCoords.dropoff.lat,
    expectedLng: FIXTURES.withCoords.dropoff.lng,
  }),
  Object.freeze({
    key: "dropoff_system",
    stop: "dropoff",
    provider: "system",
    coordinate: EXPECTED_COORDINATES.dropoff,
    expectedLat: FIXTURES.withCoords.dropoff.lat,
    expectedLng: FIXTURES.withCoords.dropoff.lng,
  }),
]);

const FIXED_CREATED_AT = "2026-12-25T00:00:00.000Z";
const MAP_VIEW_A11Y_LABELS = Object.freeze(["停靠點地圖", "Google Map"]);
const GOOGLE_MAP_LABEL = "Google 地圖";
const APPLE_MAP_LABEL = "Apple 地圖";
const NO_MAP_PROMPT = "請用下方按鈕開啟導航";
const SHA256_HEX = /^[0-9a-f]{64}$/i;

const NOT_VERIFIED = Object.freeze({
  physicalDevice: "unverified",
  releaseSigning: "unverified",
  realGoogleMapsKey: "unverified",
  googleMapsTiles: "unverified",
  realGoogleMaps: "unverified",
});

/* ---------------------------------------------------------------- helpers */

function normalizePhone(value) {
  return String(value ?? "").replace(/[\s()-]/g, "");
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (character) => `&#${character.charCodeAt(0)};`,
  );
}

function decodeXmlEntities(value) {
  return String(value ?? "").replace(
    /&(#x[0-9a-fA-F]+|#\d+|quot|apos|lt|gt|amp);/g,
    (match, entity) => {
      if (entity === "quot") return '"';
      if (entity === "apos") return "'";
      if (entity === "lt") return "<";
      if (entity === "gt") return ">";
      if (entity === "amp") return "&";
      if (entity.startsWith("#x")) {
        return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
      }
      if (entity.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
      }
      return match;
    },
  );
}

function htmlPage(title, body) {
  return `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:18px sans-serif;margin:24px;line-height:1.5}code{background:#f1f5f9;padding:2px 6px;border-radius:4px}</style>
</head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}

function hasValidLatLng(address) {
  return (
    typeof address?.lat === "number" &&
    Number.isFinite(address.lat) &&
    address.lat >= -90 &&
    address.lat <= 90 &&
    typeof address?.lng === "number" &&
    Number.isFinite(address.lng) &&
    address.lng >= -180 &&
    address.lng <= 180
  );
}

function makeRefreshMetadata(nowIso) {
  return {
    generatedAt: nowIso,
    staleAfterMs: 30_000,
    dataFreshness: "fresh",
    source: "live",
    lastSuccessfulRefreshAt: nowIso,
    nextSuggestedRefreshAt: new Date(Date.parse(nowIso) + 3_000).toISOString(),
  };
}

function buildAvailableActions(status) {
  if (status === "accepted") {
    return [{ action: "depart", enabled: true, riskLevel: "low" }];
  }
  if (status === "enroute_pickup") {
    return [{ action: "arrived_pickup", enabled: true, riskLevel: "low" }];
  }
  return [];
}

function buildTaskRecord(fixture, state, nowIso) {
  return {
    taskId: fixture.taskId,
    orderId: fixture.orderId,
    dispatchJobId: `sim-job-${fixture.taskId}`,
    assignmentId: `sim-assign-${fixture.taskId}`,
    serviceProductCode: "taxi_realtime",
    driverId: SIM_DRIVER.driverId,
    vehicleId: SIM_DRIVER.vehicleId,
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    status: state.status,
    acceptedAt: FIXED_CREATED_AT,
    departedAt: state.departedAt,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
    availableActions: buildAvailableActions(state.status),
    opsInstructions: [],
    matchingSuppressions: [],
    refresh: makeRefreshMetadata(nowIso),
  };
}

function buildOrderRecord(fixture, state, nowIso) {
  const orderStatus =
    state.status === "enroute_pickup" ? "enroute_pickup" : "driver_accepted";
  return {
    orderId: fixture.orderId,
    orderNo: fixture.orderNo,
    orderSource: "app",
    orderDomain: "owned",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    serviceProductCode: "taxi_realtime",
    status: orderStatus,
    pickup: {
      address: fixture.pickup.address,
      lat: fixture.pickup.lat,
      lng: fixture.pickup.lng,
    },
    dropoff: {
      address: fixture.dropoff.address,
      lat: fixture.dropoff.lat,
      lng: fixture.dropoff.lng,
    },
    passenger: {
      passengerId: "sim-passenger-1",
      name: "模擬乘客（虛構）",
      phone: "0900000999",
    },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: null,
    recordingId: null,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: null,
    onsiteContact: null,
    costCenter: null,
    vehiclePreference: null,
    benefitReference: null,
    direction: null,
    flightNo: null,
    terminal: null,
    luggageCount: null,
    notes: "Synthetic fixture for Android emulator map verification.",
    fixedPrice: false,
    quotedFare: {
      currency: "TWD",
      amountMinor: 25_000,
    },
    quotedFareSource: null,
    quotedFareRuleVersion: null,
    manualFareOverride: null,
    exceptionHold: null,
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    approvalState: "not_required",
    approvalRequestIds: [],
    complianceFlags: [],
    cancelledAt: null,
    cancelReason: null,
    reservationHoldStatus: "none",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    dispatchAttemptCount: 1,
    lastDispatchFailureReason: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
    createdAt: FIXED_CREATED_AT,
    updatedAt: nowIso,
  };
}

function buildUnifiedTaskView(fixture, state, nowIso) {
  const actions = buildAvailableActions(state.status);
  return {
    taskId: fixture.taskId,
    orderId: fixture.orderId,
    orderDomain: "owned",
    sourcePlatform: "drts",
    platformDisplayName: "DRTS",
    externalOrderId: null,
    nativeStatus: null,
    localStatus: state.status,
    driverActionState: "in_progress",
    allowedActions: actions.map((item) => item.action),
    routeLocked: true,
    fareAuthority: "drts",
    settlementAuthority: "drts",
    driverPayoutAuthority: "drts",
    requiresManualFallback: false,
    requiresReauth: false,
    syncIssueSummary: null,
    blockingReason: null,
    pickupSummary: fixture.pickup.address,
    dropoffSummary: fixture.dropoff.address,
    orderSummary: {
      orderId: fixture.orderId,
      serviceBucket: "standard_taxi",
      serviceProductCode: "taxi_realtime",
      businessDispatchSubtype: null,
      dispatchSemantics: "realtime",
      fixedPrice: false,
      quotedFare: {
        currency: "TWD",
        amountMinor: 25_000,
      },
    },
    deadlineAt: null,
    updatedAt: nowIso,
    availableActions: actions,
    opsInstructions: [],
    matchingSuppressions: [],
    refresh: makeRefreshMetadata(nowIso),
  };
}

function buildIdentityContext() {
  return {
    actorType: "driver_user",
    actorId: SIM_DRIVER.driverId,
    realm: "driver",
  };
}

/* ------------------------------------------- google.navigation: URI parser */

export function parseAndroidNavigationUri(rawUri) {
  const uri = String(rawUri ?? "").trim();
  if (!uri) {
    return { valid: false, uri: "", reason: "empty_uri" };
  }
  const schemeMatch = /^google\.navigation:(.*)$/i.exec(uri);
  if (!schemeMatch) {
    return { valid: false, uri, reason: "wrong_scheme" };
  }
  const rest = schemeMatch[1] ?? "";
  if (!rest || rest.includes("...") || /redacted|xxx/i.test(rest)) {
    return { valid: false, uri, reason: "redacted_or_empty_query" };
  }
  const params = new URLSearchParams(rest);
  const mode = (params.get("mode") ?? "").trim();
  if (mode !== "d") {
    return {
      valid: false,
      uri,
      reason: `unexpected_mode:${mode || "missing"}`,
    };
  }
  const q = (params.get("q") ?? "").trim();
  const coordMatch = /^([+-]?\d+(?:\.\d+)?),([+-]?\d+(?:\.\d+)?)$/.exec(q);
  if (!coordMatch) {
    return { valid: false, uri, reason: "invalid_q_coordinate" };
  }
  const latStr = coordMatch[1];
  const lngStr = coordMatch[2];
  const latitude = Number(latStr);
  const longitude = Number(lngStr);
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return { valid: false, uri, reason: "coordinate_out_of_range" };
  }
  return {
    valid: true,
    uri,
    coordinate: `${latStr},${lngStr}`,
    latitude,
    longitude,
    mode: "d",
  };
}

function emptySchemeCapture(source, handlerPackage, extra = {}) {
  return {
    captured: false,
    source,
    action: null,
    uri: null,
    coordinate: null,
    latitude: null,
    longitude: null,
    mode: null,
    handlerPackage: handlerPackage || null,
    ...extra,
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractDumpsysIntentBlocks(dumpsysText, handlerPackage) {
  const text = String(dumpsysText ?? "");
  if (!text.trim()) return [];
  const pkgPattern = handlerPackage
    ? new RegExp(`\\b${escapeRegExp(handlerPackage)}(?:/|\\b)`)
    : null;

  const candidates = [];
  // Single-line Intent { ... } or baseIntent=... entries.
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!/act=android\.intent\.action\.VIEW\b/.test(line)) continue;
    const windowLines = [line];
    if (i > 0) windowLines.unshift(lines[i - 1] ?? "");
    if (i + 1 < lines.length) windowLines.push(lines[i + 1] ?? "");
    const contextText = windowLines.join(" ");
    if (pkgPattern && !pkgPattern.test(contextText)) continue;
    const datMatch = /\bdat=(google\.navigation:[^\s}]+)/i.exec(line);
    if (datMatch?.[1]) {
      candidates.push(datMatch[1]);
    }
  }
  // Also scan Intent { ... } blocks that may span multiple lines.
  const blockPattern = /Intent\s*\{([^}]*)\}/g;
  let match;
  while ((match = blockPattern.exec(text)) !== null) {
    const body = match[1] ?? "";
    if (!/\bact=android\.intent\.action\.VIEW\b/.test(body)) continue;
    if (pkgPattern && !pkgPattern.test(body)) continue;
    const datMatch = /\bdat=(google\.navigation:[^\s}]+)/i.exec(body);
    if (datMatch?.[1]) {
      candidates.push(datMatch[1]);
    }
  }
  return candidates;
}

export function parseSchemeIntentCapture({
  receiverTsv = "",
  dumpsysText = "",
  handlerPackage = "",
} = {}) {
  const tsvLines = String(receiverTsv ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = tsvLines.length - 1; i >= 0; i -= 1) {
    const line = tsvLines[i] ?? "";
    const tabIndex = line.indexOf("\t");
    if (tabIndex === -1) continue;
    const action = line.slice(0, tabIndex).trim();
    const rawUri = line.slice(tabIndex + 1).trim();
    if (action !== "android.intent.action.VIEW") continue;
    const parsed = parseAndroidNavigationUri(rawUri);
    if (parsed.valid) {
      return {
        captured: true,
        source: "test_receiver_file",
        action,
        uri: parsed.uri,
        coordinate: parsed.coordinate,
        latitude: parsed.latitude,
        longitude: parsed.longitude,
        mode: parsed.mode,
        handlerPackage: handlerPackage || null,
      };
    }
    return emptySchemeCapture("test_receiver_file", handlerPackage, {
      action,
      uri: rawUri || null,
      reason: parsed.reason,
    });
  }

  const dumpsysCandidates = extractDumpsysIntentBlocks(
    dumpsysText,
    handlerPackage,
  );
  if (dumpsysCandidates.length > 0) {
    const lastCandidate = dumpsysCandidates[dumpsysCandidates.length - 1] ?? "";
    const parsed = parseAndroidNavigationUri(lastCandidate);
    if (parsed.valid) {
      return {
        captured: true,
        source: "dumpsys_activity",
        action: "android.intent.action.VIEW",
        uri: parsed.uri,
        coordinate: parsed.coordinate,
        latitude: parsed.latitude,
        longitude: parsed.longitude,
        mode: parsed.mode,
        handlerPackage: handlerPackage || null,
      };
    }
    return emptySchemeCapture("dumpsys_activity", handlerPackage, {
      action: "android.intent.action.VIEW",
      uri: lastCandidate || null,
      reason: parsed.reason,
    });
  }

  return emptySchemeCapture("none", handlerPackage);
}

/* ------------------------------------------- Android UI hierarchy analyzer */

const NATIVE_MAP_CLASS_PATTERN =
  /com\.google\.android\.gms\.maps|com\.rnmaps\.maps|AIRMap|MapView/i;

function parseBoundsString(raw) {
  if (typeof raw !== "string") return null;
  const match =
    /^\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]\s*\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]$/.exec(
      raw.trim(),
    );
  if (!match) return null;
  const left = Number(match[1]);
  const top = Number(match[2]);
  const right = Number(match[3]);
  const bottom = Number(match[4]);
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom) ||
    right <= left ||
    bottom <= top
  ) {
    return null;
  }
  return { left, top, right, bottom };
}

function parseBoundsValue(raw) {
  if (typeof raw === "string") return parseBoundsString(raw);
  if (
    isRecord(raw) &&
    typeof raw.x === "number" &&
    typeof raw.y === "number" &&
    typeof raw.width === "number" &&
    typeof raw.height === "number" &&
    raw.width > 0 &&
    raw.height > 0
  ) {
    return {
      left: raw.x,
      top: raw.y,
      right: raw.x + raw.width,
      bottom: raw.y + raw.height,
    };
  }
  return null;
}

function parseXmlNodes(xmlText) {
  const nodes = [];
  const nodeTagPattern = /<node\b([^>]*?)\/?\s*>/g;
  const attrPattern = /([a-zA-Z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let tagMatch;
  while ((tagMatch = nodeTagPattern.exec(xmlText)) !== null) {
    const attrsText = tagMatch[1] ?? "";
    const attrs = {};
    attrPattern.lastIndex = 0;
    let attrMatch;
    while ((attrMatch = attrPattern.exec(attrsText)) !== null) {
      const key = attrMatch[1];
      if (!key) continue;
      attrs[key] = decodeXmlEntities(attrMatch[2] ?? "");
    }
    nodes.push({
      texts: [attrs.text, attrs["content-desc"]]
        .map((v) => String(v ?? "").trim())
        .filter(Boolean),
      accessibilityTexts: [attrs["content-desc"]]
        .map((v) => String(v ?? "").trim())
        .filter(Boolean),
      className: String(attrs.class ?? "").trim(),
      resourceId: String(attrs["resource-id"] ?? "").trim(),
      bounds: parseBoundsValue(attrs.bounds),
    });
  }
  return nodes;
}

function collectMaestroJsonNodes(value, out = []) {
  if (!value) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectMaestroJsonNodes(item, out);
    return out;
  }
  if (!isRecord(value)) return out;
  const attrs = isRecord(value.attributes) ? value.attributes : value;
  const texts = [
    attrs.text,
    attrs.accessibilityText,
    attrs.accessibilityLabel,
    attrs["content-desc"],
    attrs.label,
    attrs.name,
    value.text,
    value.accessibilityText,
    value.label,
    value.name,
  ]
    .filter((v) => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
  out.push({
    texts,
    accessibilityTexts: [
      attrs.accessibilityText,
      attrs.accessibilityLabel,
      attrs["content-desc"],
      value.accessibilityText,
    ]
      .filter((v) => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean),
    className: String(
      attrs.class ?? attrs.className ?? value.class ?? "",
    ).trim(),
    resourceId: String(
      attrs["resource-id"] ?? attrs.resourceId ?? value.resourceId ?? "",
    ).trim(),
    bounds: parseBoundsValue(attrs.bounds ?? value.bounds),
  });
  if (Array.isArray(value.children)) {
    for (const child of value.children) collectMaestroJsonNodes(child, out);
  }
  return out;
}

export function inspectAndroidMapHierarchy(rawText) {
  const input = typeof rawText === "string" ? rawText.trim() : "";
  let format = "unknown";
  let nodes = [];

  if (input.startsWith("<")) {
    format = "uiautomator_xml";
    nodes = parseXmlNodes(input);
  } else if (input.startsWith("{") || input.startsWith("[")) {
    try {
      const parsed = JSON.parse(input);
      format = "maestro_json";
      nodes = collectMaestroJsonNodes(parsed);
    } catch {
      format = "invalid_json";
      nodes = [];
    }
  } else {
    const jsonStart = input.indexOf("{");
    if (jsonStart > 0) {
      try {
        const parsed = JSON.parse(input.slice(jsonStart));
        format = "maestro_json";
        nodes = collectMaestroJsonNodes(parsed);
      } catch {
        format = "invalid_json";
        nodes = [];
      }
    }
  }

  let hasMapAccessibilityNode = false;
  let mapAccessibilityLabel = null;
  let hasNativeMapClass = false;
  let hasGoogleMapLabel = false;
  let hasAppleMapLabel = false;
  let hasNoMapPrompt = false;
  let a11yMapBounds = null;
  let nativeMapBounds = null;

  for (const node of nodes) {
    if (node.texts.includes(GOOGLE_MAP_LABEL)) hasGoogleMapLabel = true;
    if (node.texts.includes(APPLE_MAP_LABEL)) hasAppleMapLabel = true;
    if (node.texts.includes(NO_MAP_PROMPT)) hasNoMapPrompt = true;

    const isTextView = node.className === "android.widget.TextView";
    const matchedMapA11yLabel = !isTextView
      ? node.accessibilityTexts.find((label) =>
          MAP_VIEW_A11Y_LABELS.includes(label),
        )
      : undefined;
    if (matchedMapA11yLabel && node.bounds !== null) {
      hasMapAccessibilityNode = true;
      if (!mapAccessibilityLabel) mapAccessibilityLabel = matchedMapA11yLabel;
      if (!a11yMapBounds) a11yMapBounds = node.bounds;
    }

    const classOrId = `${node.className} ${node.resourceId}`;
    if (NATIVE_MAP_CLASS_PATTERN.test(classOrId) && node.bounds !== null) {
      hasNativeMapClass = true;
      if (!nativeMapBounds) nativeMapBounds = node.bounds;
    }
  }

  return {
    format,
    nodeCount: nodes.length,
    hasMapAccessibilityNode,
    mapAccessibilityLabel,
    hasNativeMapClass,
    hasMapComponent: hasMapAccessibilityNode || hasNativeMapClass,
    hasGoogleMapLabel,
    hasAppleMapLabel,
    hasNoMapPrompt,
    mapBounds: a11yMapBounds ?? nativeMapBounds,
  };
}

/* ------------------------------------------------------------------ checks */

function reader(events) {
  const problems = [];
  return {
    problems,
    need(what, after, matches) {
      if (after === undefined) return undefined;
      const found = events.find(
        (event) => event.seq > (after?.seq ?? 0) && matches(event),
      );
      if (!found) problems.push(`missing: ${what}`);
      return found;
    },
    mark(label) {
      return this.need(
        `flow marker ${label}`,
        null,
        (event) => event.caller === "flow" && event.path === label,
      );
    },
  };
}

function finish(read, evidence) {
  const sequence = Object.fromEntries(
    Object.entries(evidence).map(([name, event]) => [name, event?.seq ?? null]),
  );
  return {
    passed: read.problems.length === 0,
    problems: read.problems,
    sequence,
  };
}

const isAuthenticatedAppGet = (path) => (event) =>
  event.caller === "app" &&
  event.method === "GET" &&
  event.path === path &&
  event.status === 200 &&
  event.note?.authenticated === true;

const isRegisterSuccess = (event) =>
  event.caller === "app" &&
  event.method === "POST" &&
  event.path === "/api/auth/driver/device/register" &&
  event.status === 200;

const isGoogleNavRequest = (event) =>
  event.caller === "browser" &&
  event.method === "GET" &&
  event.host === HOSTS.googleNav &&
  event.path === "/maps/dir/" &&
  event.status === 200;

const isBrowserCheckProbe = (event) =>
  event.caller === "probe" &&
  event.method === "GET" &&
  event.host === HOSTS.googleNav &&
  event.path === "/_driver-browser-check" &&
  event.status === 200;

const isSchemeNavObservation = (event) =>
  event.caller === "emulator" && event.path === "scheme_nav";

const isDepartPost = (taskId) => (event) =>
  event.caller === "app" &&
  event.method === "POST" &&
  event.path === `/api/driver/tasks/${taskId}/depart`;

function checkDriverRegisterAndOpenTrip(events) {
  const read = reader(events);
  const register = read.need(
    "formal driver device registration (POST /api/auth/driver/device/register)",
    null,
    isRegisterSuccess,
  );
  const tasks = read.need(
    "authenticated driver task list read after registration",
    register,
    isAuthenticatedAppGet("/api/driver/tasks"),
  );
  const order = read.need(
    "authenticated order detail read for with-coords task",
    tasks,
    isAuthenticatedAppGet(
      `/api/driver/tasks/${FIXTURES.withCoords.taskId}/order`,
    ),
  );
  return finish(read, { register, tasks, order });
}

function checkNoKeyTripWithoutMap(events, options = {}) {
  const read = reader(events);
  const noKeyBuild = options.build?.builds?.noKey;
  if (noKeyBuild?.googleMapsKeyEmpty !== true) {
    read.problems.push(
      "noKey build did not confirm empty driver_google_maps_key resource",
    );
  }
  if (noKeyBuild?.manifestMetaDataLinked !== true) {
    read.problems.push(
      "noKey build did not confirm com.google.android.geo.API_KEY links to driver_google_maps_key",
    );
  }
  const order = read.need(
    "authenticated order read with pickup and dropoff coordinates",
    null,
    (event) =>
      isAuthenticatedAppGet(
        `/api/driver/tasks/${FIXTURES.withCoords.taskId}/order`,
      )(event) &&
      event.note?.hasPickupCoord === true &&
      event.note?.hasDropoffCoord === true,
  );
  const markersVisible = read.mark("no_key_addresses_and_coords_visible");
  const hierarchy = options.hierarchies?.noKey ?? null;
  if (!hierarchy || !(hierarchy.nodeCount > 0)) {
    read.problems.push("noKey UI hierarchy dump is missing or empty");
  } else {
    if (hierarchy.hasMapComponent === true) {
      read.problems.push("noKey build unexpectedly rendered a map component");
    }
    if (hierarchy.hasGoogleMapLabel === true) {
      read.problems.push(
        "noKey build unexpectedly displayed Google 地圖 label",
      );
    }
    if (hierarchy.hasAppleMapLabel === true) {
      read.problems.push("noKey build unexpectedly displayed Apple 地圖 label");
    }
    if (hierarchy.hasNoMapPrompt !== true) {
      read.problems.push(
        "noKey build did not display 請用下方按鈕開啟導航 prompt in hierarchy",
      );
    }
  }
  return finish(read, { order, markersVisible });
}

function checkNavigationWebFallbackAllFour(events, options = {}) {
  const read = reader(events);
  if (
    options.build?.googleNavigationPaths?.webFallbackHandlerDisabledOrAbsent !==
    true
  ) {
    read.problems.push(
      "web fallback scenario did not confirm google.navigation: handler was disabled or absent",
    );
  }

  const evidence = {};
  const taps = [];
  let prevSeq = 0;
  for (const target of NAVIGATION_TARGETS) {
    const label = `tap_web_${target.key}`;
    const tap = events.find(
      (event) =>
        event.seq > prevSeq && event.caller === "flow" && event.path === label,
    );
    if (!tap) {
      read.problems.push(`missing: flow marker ${label} in expected order`);
    } else {
      prevSeq = tap.seq;
    }
    taps.push({ target, tap: tap ?? null });
    evidence[label] = tap ?? null;
  }

  for (let i = 0; i < taps.length; i += 1) {
    const { target, tap } = taps[i];
    if (!tap) continue;
    const nextTapSeq = taps
      .slice(i + 1)
      .map((item) => item.tap?.seq)
      .find((seq) => typeof seq === "number");
    const nav = events.find(
      (event) =>
        isGoogleNavRequest(event) &&
        event.seq > tap.seq &&
        (nextTapSeq === undefined || event.seq < nextTapSeq),
    );
    evidence[`web_${target.key}`] = nav ?? null;
    if (!nav) {
      read.problems.push(
        `missing: www.google.com/maps/dir/ request for ${target.key} between tap markers`,
      );
      continue;
    }
    if (nav.query?.api !== "1") {
      read.problems.push(
        `${target.key}: Google navigation api param was "${nav.query?.api ?? ""}", expected "1"`,
      );
    }
    if (nav.query?.travelmode !== "driving") {
      read.problems.push(
        `${target.key}: Google navigation travelmode was "${nav.query?.travelmode ?? ""}", expected "driving"`,
      );
    }
    if (nav.query?.destination !== target.coordinate) {
      read.problems.push(
        `${target.key}: Google navigation destination was "${nav.query?.destination ?? ""}", expected "${target.coordinate}"`,
      );
    }
  }

  const allWebNavs = events.filter(isGoogleNavRequest);
  if (allWebNavs.length !== NAVIGATION_TARGETS.length) {
    read.problems.push(
      `expected exactly ${NAVIGATION_TARGETS.length} www.google.com/maps/dir/ requests, received ${allWebNavs.length}`,
    );
  }
  const strayScheme = events.filter(isSchemeNavObservation);
  if (strayScheme.length > 0) {
    read.problems.push(
      `unexpected google.navigation: scheme observation(s) during web fallback scenario: ${strayScheme.length}`,
    );
  }

  return finish(read, evidence);
}

function checkNavigationSchemeHandlerAndReturnAction(events, options = {}) {
  const read = reader(events);
  const handler = options.build?.googleNavigationHandler;
  const activePackage =
    typeof handler?.activePackage === "string"
      ? handler.activePackage.trim()
      : "";
  const resolvedActivity =
    typeof handler?.resolvedActivity === "string"
      ? handler.resolvedActivity.trim()
      : "";
  if (!activePackage) {
    read.problems.push(
      "googleNavigationHandler.activePackage is missing from build metadata",
    );
  }
  if (!resolvedActivity) {
    read.problems.push(
      "googleNavigationHandler.resolvedActivity is missing from build metadata",
    );
  }

  const evidence = {};
  const taps = [];
  let prevSeq = 0;
  for (const target of NAVIGATION_TARGETS) {
    const label = `tap_scheme_${target.key}`;
    const tap = events.find(
      (event) =>
        event.seq > prevSeq && event.caller === "flow" && event.path === label,
    );
    if (!tap) {
      read.problems.push(`missing: flow marker ${label} in expected order`);
    } else {
      prevSeq = tap.seq;
    }
    taps.push({ target, tap: tap ?? null });
    evidence[label] = tap ?? null;
  }

  let lastSchemeSeq = 0;
  for (let i = 0; i < taps.length; i += 1) {
    const { target, tap } = taps[i];
    if (!tap) continue;
    const nextTapSeq = taps
      .slice(i + 1)
      .map((item) => item.tap?.seq)
      .find((seq) => typeof seq === "number");
    const obs = events.find(
      (event) =>
        isSchemeNavObservation(event) &&
        event.seq > tap.seq &&
        (nextTapSeq === undefined || event.seq < nextTapSeq),
    );
    evidence[`scheme_${target.key}`] = obs ?? null;
    if (!obs) {
      read.problems.push(
        `missing: google.navigation: scheme observation for ${target.key} between tap markers`,
      );
      continue;
    }
    if (obs.seq > lastSchemeSeq) lastSchemeSeq = obs.seq;
    const note = obs.note ?? {};
    if (note.captured !== true) {
      read.problems.push(
        `${target.key}: google.navigation: intent was not captured`,
      );
      continue;
    }
    if (note.stop !== target.stop || note.provider !== target.provider) {
      read.problems.push(
        `${target.key}: observation stop/provider (${note.stop ?? ""}/${note.provider ?? ""}) did not match ${target.stop}/${target.provider}`,
      );
    }
    if (note.action !== "android.intent.action.VIEW") {
      read.problems.push(
        `${target.key}: intent action was "${note.action ?? ""}", expected "android.intent.action.VIEW"`,
      );
    }
    if (note.mode !== "d") {
      read.problems.push(
        `${target.key}: intent mode was "${note.mode ?? ""}", expected "d"`,
      );
    }
    if (activePackage && note.handlerPackage !== activePackage) {
      read.problems.push(
        `${target.key}: handler package was "${note.handlerPackage ?? ""}", expected "${activePackage}"`,
      );
    }
    const parsedUri = parseAndroidNavigationUri(note.uri);
    if (!parsedUri.valid) {
      read.problems.push(
        `${target.key}: captured google.navigation: URI is invalid (${parsedUri.reason})`,
      );
    } else if (parsedUri.coordinate !== target.coordinate) {
      read.problems.push(
        `${target.key}: captured URI coordinate was "${parsedUri.coordinate}", expected "${target.coordinate}"`,
      );
    }
    if (note.coordinate !== target.coordinate) {
      read.problems.push(
        `${target.key}: observation coordinate was "${note.coordinate ?? ""}", expected "${target.coordinate}"`,
      );
    }
  }

  const allSchemeObs = events.filter(isSchemeNavObservation);
  if (allSchemeObs.length !== NAVIGATION_TARGETS.length) {
    read.problems.push(
      `expected exactly ${NAVIGATION_TARGETS.length} google.navigation: observations, received ${allSchemeObs.length}`,
    );
  }
  const strayWeb = events.filter(isGoogleNavRequest);
  if (strayWeb.length > 0) {
    read.problems.push(
      `unexpected www.google.com/maps/dir/ fallback request(s) during scheme handler scenario: ${strayWeb.length}`,
    );
  }

  const returnMark = events.find(
    (event) =>
      event.caller === "flow" &&
      event.path === "returned_from_nav_tap_depart" &&
      event.seq > lastSchemeSeq,
  );
  evidence.returned_from_nav_tap_depart = returnMark ?? null;
  if (!returnMark) {
    read.problems.push(
      "missing: flow marker returned_from_nav_tap_depart after last scheme navigation",
    );
  }

  const allDeparts = events.filter(isDepartPost(FIXTURES.withCoords.taskId));
  if (allDeparts.length === 0) {
    read.problems.push(
      `missing: POST /api/driver/tasks/${FIXTURES.withCoords.taskId}/depart`,
    );
  } else if (allDeparts.length > 1) {
    read.problems.push(
      `expected return-to-app depart action exactly once, received ${allDeparts.length} requests`,
    );
  }
  const depart = returnMark
    ? read.need(
        "depart action (HTTP 200) after returning from navigation",
        returnMark,
        (event) =>
          isDepartPost(FIXTURES.withCoords.taskId)(event) &&
          event.status === 200 &&
          event.note?.authenticated === true,
      )
    : undefined;
  evidence.depart = depart ?? null;
  const refreshedTasks = depart
    ? read.need(
        "authenticated task list read reflecting enroute_pickup after return depart",
        depart,
        (event) =>
          isAuthenticatedAppGet("/api/driver/tasks")(event) &&
          event.note?.activeStatus === "enroute_pickup",
      )
    : undefined;
  evidence.refreshedTasks = refreshedTasks ?? null;

  return finish(read, evidence);
}

function checkTripMissingCoordinates(events) {
  const read = reader(events);
  const order = read.need(
    "authenticated order read for missing-coordinates task",
    null,
    (event) =>
      isAuthenticatedAppGet(
        `/api/driver/tasks/${FIXTURES.missingCoords.taskId}/order`,
      )(event) &&
      event.note?.hasPickupCoord === false &&
      event.note?.hasDropoffCoord === false,
  );
  const strayNav = events.filter(
    (event) => isGoogleNavRequest(event) || isSchemeNavObservation(event),
  );
  if (strayNav.length > 0) {
    read.problems.push(
      "navigation was triggered during trip_missing_coordinates scenario",
    );
  }
  const tap = read.mark("tap_missing_coords_depart");
  const allDeparts = events.filter(isDepartPost(FIXTURES.missingCoords.taskId));
  if (allDeparts.length === 0) {
    read.problems.push(
      `missing: POST /api/driver/tasks/${FIXTURES.missingCoords.taskId}/depart`,
    );
  } else if (allDeparts.length > 1) {
    read.problems.push(
      `expected missing-coords depart action exactly once, received ${allDeparts.length} requests`,
    );
  }
  const depart = read.need(
    "depart action (HTTP 200) after tapping trip action on missing-coords task",
    tap,
    (event) =>
      isDepartPost(FIXTURES.missingCoords.taskId)(event) &&
      event.status === 200 &&
      event.note?.authenticated === true,
  );
  const refreshedTasks = read.need(
    "authenticated task list read reflecting enroute_pickup after missing-coords depart",
    depart,
    (event) =>
      isAuthenticatedAppGet("/api/driver/tasks")(event) &&
      event.note?.activeStatus === "enroute_pickup",
  );
  return finish(read, { order, tap, depart, refreshedTasks });
}

function checkTestKeyShowsGoogleMap(events, options = {}) {
  const read = reader(events);
  const testKeyBuild = options.build?.builds?.testKey;
  if (testKeyBuild?.googleMapsKeyMode !== "synthetic_test_key") {
    read.problems.push("testKey build did not record synthetic_test_key mode");
  }
  if (testKeyBuild?.googleMapsKeyMatchesSynthetic !== true) {
    read.problems.push(
      "testKey build did not confirm packaged driver_google_maps_key matches the synthetic test key",
    );
  }
  if (testKeyBuild?.manifestMetaDataLinked !== true) {
    read.problems.push(
      "testKey build did not confirm com.google.android.geo.API_KEY links to driver_google_maps_key",
    );
  }
  const order = read.need(
    "authenticated order read with pickup and dropoff coordinates",
    null,
    (event) =>
      isAuthenticatedAppGet(
        `/api/driver/tasks/${FIXTURES.withCoords.taskId}/order`,
      )(event) &&
      event.note?.hasPickupCoord === true &&
      event.note?.hasDropoffCoord === true,
  );
  const hierarchy = options.hierarchies?.testKey ?? null;
  if (!hierarchy || !(hierarchy.nodeCount > 0)) {
    read.problems.push("testKey UI hierarchy dump is missing or empty");
  } else {
    if (hierarchy.hasMapComponent !== true) {
      read.problems.push("testKey build did not render a map component");
    }
    if (hierarchy.hasMapAccessibilityNode !== true) {
      read.problems.push(
        "testKey build did not expose map accessibility node (停靠點地圖 or Google Map)",
      );
    }
    if (hierarchy.hasGoogleMapLabel !== true) {
      read.problems.push("testKey build did not display Google 地圖 label");
    }
    if (hierarchy.hasNoMapPrompt === true) {
      read.problems.push(
        "testKey build unexpectedly displayed 請用下方按鈕開啟導航 prompt",
      );
    }
    if (hierarchy.hasAppleMapLabel === true) {
      read.problems.push(
        "testKey build unexpectedly displayed Apple 地圖 label",
      );
    }
    if (!hierarchy.mapBounds) {
      read.problems.push(
        "testKey build map component has missing/empty bounds",
      );
    }
  }
  return finish(read, { order });
}

export const SCENARIOS = Object.freeze({
  driver_register_and_open_trip: {
    acceptance: "司機透過正式裝置註冊與認證 API 登入並開啟行程頁",
    check: checkDriverRegisterAndOpenTrip,
  },
  no_key_trip_without_map: {
    acceptance:
      "未設定金鑰時顯示上下車地址、座標與開啟導航提示；無地圖元件與 Google 地圖標示",
    check: checkNoKeyTripWithoutMap,
  },
  navigation_web_fallback_all_four: {
    acceptance:
      "無 google.navigation: 處理程式時，上下車點各測 Google 與系統導航共四次皆改開 Google 地圖網頁且座標正確",
    check: checkNavigationWebFallbackAllFour,
  },
  navigation_scheme_handler_and_return_action: {
    acceptance:
      "有 google.navigation: 處理程式時四次皆開啟該程式且座標正確，返回 App 後可繼續執行行程動作",
    check: checkNavigationSchemeHandlerAndReturnAction,
  },
  trip_missing_coordinates: {
    acceptance: "缺座標地點不顯示導航按鈕並提示聯絡派車台；行程動作仍可送出",
    check: checkTripMissingCoordinates,
  },
  test_key_shows_google_map: {
    acceptance:
      "使用測試假金鑰的版本其 APK 內含該設定且畫面標示 Google 地圖並出現地圖元件",
    check: checkTestKeyShowsGoogleMap,
  },
});

export function checkScenario(name, events, options = {}) {
  const scenario = SCENARIOS[name];
  if (!scenario) throw new Error(`unknown scenario: ${name}`);
  const own = events.filter((event) => event.scenario === name);
  const result = scenario.check(own, options);
  const refused = own.filter((event) => event.caller === "refused");
  for (const event of refused) {
    result.problems.push(`unexpected host was used: ${event.host}`);
  }
  return {
    scenario: name,
    acceptance: scenario.acceptance,
    ...result,
    passed: result.passed && refused.length === 0,
  };
}

/* ----------------------------------------------------------------- receipt */

export function buildReceipt({
  build,
  ui = {},
  events = [],
  hierarchies = {},
}) {
  const buildProblems = [];
  const noKeySha = String(build?.builds?.noKey?.apkSha256 ?? "");
  const testKeySha = String(build?.builds?.testKey?.apkSha256 ?? "");
  if (!SHA256_HEX.test(noKeySha)) {
    buildProblems.push("noKey apkSha256 is missing or invalid");
  }
  if (!SHA256_HEX.test(testKeySha)) {
    buildProblems.push("testKey apkSha256 is missing or invalid");
  }
  if (
    SHA256_HEX.test(noKeySha) &&
    SHA256_HEX.test(testKeySha) &&
    noKeySha.toLowerCase() === testKeySha.toLowerCase()
  ) {
    buildProblems.push(
      "noKey and testKey APKs must have distinct apkSha256 hashes",
    );
  }

  const globalRefused = events.filter(
    (event) => event.scenario !== "setup" && event.caller === "refused",
  );
  if (globalRefused.length > 0) {
    const hosts = [...new Set(globalRefused.map((event) => event.host))].join(
      ", ",
    );
    buildProblems.push(`refused host contacted outside setup: ${hosts}`);
  }

  const scenarios = Object.keys(SCENARIOS).map((name) => {
    const server = checkScenario(name, events, { build, hierarchies });
    const screen = ui[name] ?? "not_run";
    return {
      scenario: name,
      acceptance: server.acceptance,
      screen,
      server: server.passed ? "passed" : "failed",
      problems: server.problems,
      requestSequence: server.sequence,
      passed: screen === "passed" && server.passed,
    };
  });

  const simulated = [
    "driver API (device registration, tasks, task views, order, depart, heartbeats)",
    "www.google.com/maps/dir/ web navigation target",
  ];
  if (build?.googleNavigationHandler?.testOnlyReceiverInstalled === true) {
    simulated.push(
      `test-only google.navigation: receiver APK (${build.googleNavigationHandler.activePackage ?? TEST_NAV_RECEIVER_PACKAGE})`,
    );
  }

  return {
    schemaVersion: 1,
    task: TASK_ID,
    parentTask: PARENT_TASK_ID,
    baselineOriginDevSha: BASELINE_ORIGIN_DEV_SHA,
    requiredAncestors: [...REQUIRED_ANCESTOR_SHAS],
    environment: "android_emulator",
    ...build,
    signing: {
      signed: false,
      playStoreSigning: false,
      easBuild: false,
      note: "Debug keystore signature only; no Google Play signing, EAS, or release certificate.",
    },
    simulated,
    hierarchies: {
      noKey: hierarchies?.noKey ?? null,
      testKey: hierarchies?.testKey ?? null,
    },
    notVerified: { ...NOT_VERIFIED },
    buildProblems,
    scenarios,
    passed:
      buildProblems.length === 0 &&
      scenarios.every((scenario) => scenario.passed),
  };
}

/* ----------------------------------------------------------------- service */

export function createLocalService({
  now = () => new Date(),
  waitMs = 180_000,
} = {}) {
  const events = [];
  let scenario = "setup";
  const accessTokens = new Map();
  const refreshTokens = new Map();
  const taskStates = {
    [FIXTURES.withCoords.taskId]: { status: "accepted", departedAt: null },
    [FIXTURES.missingCoords.taskId]: { status: "accepted", departedAt: null },
  };
  const newToken = (prefix) => `${prefix}-${randomBytes(12).toString("hex")}`;

  function activeFixture() {
    return scenario === "trip_missing_coordinates"
      ? FIXTURES.missingCoords
      : FIXTURES.withCoords;
  }

  function record(caller, request, url, host) {
    const query = {};
    // Only record non-secret navigation params; never log tokens, codes, or phones.
    for (const name of [
      "api",
      "destination",
      "travelmode",
      "driverId",
      "orderId",
    ]) {
      if (url.searchParams.has(name)) query[name] = url.searchParams.get(name);
    }
    const event = {
      seq: events.length + 1,
      at: now().toISOString(),
      scenario,
      caller,
      method: request.method,
      host,
      path: url.pathname,
      ...(Object.keys(query).length > 0 ? { query } : {}),
      status: null,
    };
    events.push(event);
    return event;
  }

  function issueSession(deviceId) {
    const issuedAt = now().toISOString();
    const accessToken = newToken("sim-driver-access");
    const refreshToken = newToken("sim-driver-refresh");
    accessTokens.set(accessToken, { driverId: SIM_DRIVER.driverId, deviceId });
    refreshTokens.set(refreshToken, {
      driverId: SIM_DRIVER.driverId,
      deviceId,
    });
    return {
      accessToken,
      refreshToken,
      tokenType: "Bearer",
      expiresIn: "3600s",
      refreshExpiresIn: "2592000s",
      driverId: SIM_DRIVER.driverId,
      deviceId,
      bindingId: SIM_DRIVER.bindingId,
      issuedAt,
      identity: buildIdentityContext(),
    };
  }

  function answerApi(request, url, body, event) {
    const ok = (data) => ({ status: 200, body: { data } });
    const fail = (status, code, message = code) => ({
      status,
      body: { error: { code, message } },
    });
    const nowIso = now().toISOString();
    const route = `${request.method} ${url.pathname}`;

    if (route === "GET /health") return { status: 200, body: { ok: true } };

    if (route === "POST /api/auth/driver/device/register") {
      const code = String(body?.registrationCode ?? "").trim();
      const contact = normalizePhone(body?.registrationContact);
      const deviceId = String(body?.deviceId ?? "").trim();
      if (
        code !== SIM_DRIVER.registrationCode ||
        contact !== SIM_DRIVER.registrationContact ||
        !deviceId
      ) {
        event.note = { registered: false };
        return fail(401, "DRIVER_REGISTRATION_INVALID", "Invalid registration");
      }
      event.note = { registered: true, driverId: SIM_DRIVER.driverId };
      return ok(issueSession(deviceId));
    }

    if (route === "POST /api/auth/driver/device/refresh") {
      const refreshToken = String(body?.refreshToken ?? "");
      const existing = refreshTokens.get(refreshToken);
      if (!existing || !refreshTokens.delete(refreshToken)) {
        return fail(
          401,
          "DRIVER_DEVICE_REFRESH_INVALID",
          "Invalid refresh token",
        );
      }
      return ok(issueSession(String(body?.deviceId ?? existing.deviceId)));
    }

    const authHeader = String(request.headers.authorization ?? "");
    const bearer = /^Bearer (.+)$/.exec(authHeader);
    const session = bearer ? accessTokens.get(bearer[1]) : undefined;
    if (!session) {
      event.note = { authenticated: false };
      return fail(401, "UNAUTHORIZED", "Unauthorized");
    }
    event.note = { authenticated: true };

    if (route === "POST /api/auth/driver/device/revoke") {
      if (bearer) accessTokens.delete(bearer[1]);
      return ok({
        bindingId: SIM_DRIVER.bindingId,
        deviceId: session.deviceId,
        driverId: session.driverId,
        revokedAt: nowIso,
      });
    }

    if (route === "GET /api/admin/flags") {
      return ok({
        flags: [
          {
            key: "driver-app.shift",
            enabled: false,
            description: "Disabled for emulator map check",
            updatedAt: nowIso,
          },
          {
            key: "driver-app.tasks",
            enabled: true,
            description: "Enabled for emulator map check",
            updatedAt: nowIso,
          },
        ],
        notes: [],
      });
    }

    const flagMatch = /^GET \/api\/admin\/flags\/([^/]+)\/enabled$/.exec(route);
    if (flagMatch) {
      const key = decodeURIComponent(flagMatch[1]);
      return ok({ key, enabled: key !== "driver-app.shift" });
    }

    if (route === "GET /api/identity/context") {
      return ok(buildIdentityContext());
    }

    if (route === "GET /api/platform-presence") {
      return ok({
        driverId: SIM_DRIVER.driverId,
        presences: [],
        bindablePlatforms: [],
        driverSuppression: { incidentHeld: false, onLeave: false },
        ownedDispatchBlock: null,
        adapterStatuses: [],
        matchingSuppressions: [],
        opsInstructions: [],
        refresh: makeRefreshMetadata(nowIso),
      });
    }

    if (route === "GET /api/shift-attendance/shifts") {
      return ok({ items: [] });
    }

    const settingsMatch = /^GET \/api\/driver-settings\/([^/]+)$/.exec(route);
    if (settingsMatch) {
      const driverId = decodeURIComponent(settingsMatch[1]);
      if (driverId !== session.driverId) {
        return fail(
          403,
          "FORBIDDEN",
          "Cannot access another driver's settings",
        );
      }
      return ok({
        driverId: SIM_DRIVER.driverId,
        language: "zh-TW",
        notificationsEnabled: true,
        autoAcceptEnabled: false,
        maxAcceptRadius: null,
        preferredAreas: [],
        updatedAt: nowIso,
      });
    }

    if (
      route === "GET /api/driver/platform-notices" ||
      route === "GET /api/driver/platform-notices/notifications" ||
      route === "GET /api/notifications"
    ) {
      return ok({ items: [] });
    }

    if (route === "GET /api/driver/tasks") {
      const fixture = activeFixture();
      const state = taskStates[fixture.taskId];
      event.note = {
        authenticated: true,
        taskId: fixture.taskId,
        activeStatus: state.status,
      };
      return ok({
        items: [buildTaskRecord(fixture, state, nowIso)],
        opsInstructions: [],
        matchingSuppressions: [],
        refresh: makeRefreshMetadata(nowIso),
      });
    }

    if (route === "GET /api/driver/task-views") {
      const fixture = activeFixture();
      const state = taskStates[fixture.taskId];
      event.note = {
        authenticated: true,
        taskId: fixture.taskId,
        activeStatus: state.status,
      };
      return ok({
        items: [buildUnifiedTaskView(fixture, state, nowIso)],
        opsInstructions: [],
        matchingSuppressions: [],
        refresh: makeRefreshMetadata(nowIso),
      });
    }

    const orderMatch = /^GET \/api\/driver\/tasks\/([^/]+)\/order$/.exec(route);
    if (orderMatch) {
      const taskId = decodeURIComponent(orderMatch[1]);
      const fixture = Object.values(FIXTURES).find(
        (item) => item.taskId === taskId,
      );
      if (!fixture) return fail(404, "ORDER_NOT_FOUND", "Order not found");
      const state = taskStates[fixture.taskId];
      event.note = {
        authenticated: true,
        taskId: fixture.taskId,
        orderId: fixture.orderId,
        hasPickupCoord: hasValidLatLng(fixture.pickup),
        hasDropoffCoord: hasValidLatLng(fixture.dropoff),
      };
      return ok(buildOrderRecord(fixture, state, nowIso));
    }

    const departMatch = /^POST \/api\/driver\/tasks\/([^/]+)\/depart$/.exec(
      route,
    );
    if (departMatch) {
      const taskId = decodeURIComponent(departMatch[1]);
      const fixture = Object.values(FIXTURES).find(
        (item) => item.taskId === taskId,
      );
      if (!fixture) return fail(404, "TASK_NOT_FOUND", "Task not found");
      const state = taskStates[fixture.taskId];
      if (state.status !== "accepted") {
        event.note = {
          authenticated: true,
          taskId,
          action: "depart",
          status: state.status,
          duplicate: true,
        };
        return fail(409, "INVALID_TASK_TRANSITION", "Task already departed");
      }
      state.status = "enroute_pickup";
      state.departedAt =
        typeof body?.departedAt === "string" && body.departedAt.trim()
          ? body.departedAt
          : nowIso;
      const updatedTask = buildTaskRecord(fixture, state, nowIso);
      const receipt = {
        actionId: newToken("sim-action"),
        auditId: newToken("sim-audit"),
        resourceType: "driver_task",
        resourceId: taskId,
        status: "completed",
        message: "已更新為前往上車點（模擬）",
        actorId: SIM_DRIVER.driverId,
        actorType: "driver_user",
        actionName: "depart",
        createdAt: nowIso,
      };
      event.note = {
        authenticated: true,
        taskId,
        action: "depart",
        status: state.status,
      };
      return ok({ ...updatedTask, actionReceipt: receipt });
    }

    const taskMatch = /^GET \/api\/driver\/tasks\/([^/]+)$/.exec(route);
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      const fixture = Object.values(FIXTURES).find(
        (item) => item.taskId === taskId,
      );
      if (!fixture) return fail(404, "TASK_NOT_FOUND", "Task not found");
      return ok(buildTaskRecord(fixture, taskStates[fixture.taskId], nowIso));
    }

    const viewMatch = /^GET \/api\/driver\/task-views\/([^/]+)$/.exec(route);
    if (viewMatch) {
      const taskId = decodeURIComponent(viewMatch[1]);
      const fixture = Object.values(FIXTURES).find(
        (item) => item.taskId === taskId,
      );
      if (!fixture) return fail(404, "TASK_NOT_FOUND", "Task not found");
      return ok(
        buildUnifiedTaskView(fixture, taskStates[fixture.taskId], nowIso),
      );
    }

    if (route === "POST /api/driver/location-heartbeats/batch") {
      const items = Array.isArray(body?.items) ? body.items : [];
      return ok({
        items: items.map((item) => ({
          eventId: String(item?.eventId ?? ""),
          accepted: true,
          duplicate: false,
          currentLocationUpdated: true,
          serverReceivedAt: nowIso,
        })),
      });
    }

    return fail(404, "NOT_PROVIDED", `Not provided: ${route}`);
  }

  function send(response, event, status, headers, body) {
    if (event) event.status = status;
    response.writeHead(status, { "Cache-Control": "no-store", ...headers });
    response.end(body);
  }

  const html = { "Content-Type": "text/html; charset=utf-8" };
  const text = { "Content-Type": "text/plain; charset=utf-8" };
  const json = { "Content-Type": "application/json; charset=utf-8" };

  function handleApi(request, response, url, host) {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const event = record("app", request, url, host);
      let body = null;
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        body = raw ? JSON.parse(raw) : null;
      } catch {
        send(response, event, 400, json, '{"error":{"code":"invalid_json"}}');
        return;
      }
      const answer = answerApi(request, url, body, event);
      send(response, event, answer.status, json, JSON.stringify(answer.body));
    });
  }

  function handlePublic(request, response) {
    const host = String(request.headers.host ?? "").replace(/:\d+$/, "");
    const url = new URL(request.url ?? "/", `https://${HOSTS.api}`);
    if (host === HOSTS.api) {
      return handleApi(request, response, url, host);
    }
    if (host === HOSTS.googleNav) {
      if (url.pathname === "/_driver-browser-check") {
        const event = record("probe", request, url, host);
        return send(
          response,
          event,
          200,
          html,
          htmlPage(
            "DRTS 模擬瀏覽器就緒（非 Google）",
            "<p>此頁面由本機 runner 提供。</p>",
          ),
        );
      }
      if (
        scenario === "setup" &&
        request.method === "GET" &&
        url.pathname === "/"
      ) {
        const event = record("probe", request, url, host);
        return send(response, event, 200, text, "ok");
      }
      const event = record("browser", request, url, host);
      if (url.pathname === "/maps/dir/") {
        const destination = url.searchParams.get("destination") ?? "";
        const travelmode = url.searchParams.get("travelmode") ?? "";
        return send(
          response,
          event,
          200,
          html,
          htmlPage(
            "模擬 Google 導航（非 Google）",
            `<h2 id="nav-destination">${escapeHtml(destination)}</h2>` +
              `<p>目的地座標：<code>${escapeHtml(destination)}</code></p>` +
              `<p>交通方式：<code>${escapeHtml(travelmode)}</code></p>`,
          ),
        );
      }
      return send(
        response,
        event,
        404,
        html,
        htmlPage("Not Found", "<p>Only /maps/dir/ is simulated.</p>"),
      );
    }
    if (
      REFUSED_HOSTS.includes(host) &&
      scenario === "setup" &&
      request.method === "GET" &&
      url.pathname === "/"
    ) {
      const event = record("probe", request, url, host);
      return send(response, event, 421, text, "host mapped to runner");
    }
    const event = record("refused", request, url, host);
    return send(response, event, 421, html, "host not permitted");
  }

  const waits = {
    browser_check: (own) => own.some(isBrowserCheckProbe),
    registered: (own) => own.some(isRegisterSuccess),
    trip_loaded: (own) =>
      own.some(
        isAuthenticatedAppGet(
          `/api/driver/tasks/${activeFixture().taskId}/order`,
        ),
      ),
    web_nav_1: (own) => own.filter(isGoogleNavRequest).length >= 1,
    web_nav_2: (own) => own.filter(isGoogleNavRequest).length >= 2,
    web_nav_3: (own) => own.filter(isGoogleNavRequest).length >= 3,
    web_nav_4: (own) => own.filter(isGoogleNavRequest).length >= 4,
    departed: (own) =>
      own.some(
        (event) =>
          isDepartPost(activeFixture().taskId)(event) && event.status === 200,
      ),
  };

  function handleControl(request, response) {
    const reply = (status, body) =>
      send(response, null, status, json, JSON.stringify(body));
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const [, action, name] = url.pathname.split("/");

    if (
      request.method === "POST" &&
      action === "observe" &&
      name === "scheme_nav"
    ) {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        let body = {};
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          body = raw ? JSON.parse(raw) : {};
        } catch {
          reply(400, { error: "invalid_json" });
          return;
        }
        const event = record(
          "emulator",
          request,
          { pathname: "scheme_nav", searchParams: new URLSearchParams() },
          "control",
        );
        event.status = 200;
        event.note = {
          captured: body.captured === true,
          source: typeof body.source === "string" ? body.source : "none",
          stop: typeof body.stop === "string" ? body.stop : null,
          provider: typeof body.provider === "string" ? body.provider : null,
          action: typeof body.action === "string" ? body.action : null,
          uri: typeof body.uri === "string" ? body.uri : null,
          coordinate:
            typeof body.coordinate === "string" ? body.coordinate : null,
          latitude:
            typeof body.latitude === "number" && Number.isFinite(body.latitude)
              ? body.latitude
              : null,
          longitude:
            typeof body.longitude === "number" &&
            Number.isFinite(body.longitude)
              ? body.longitude
              : null,
          mode: typeof body.mode === "string" ? body.mode : null,
          handlerPackage:
            typeof body.handlerPackage === "string"
              ? body.handlerPackage
              : null,
          resolvedActivity:
            typeof body.resolvedActivity === "string"
              ? body.resolvedActivity
              : null,
          ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
        };
        reply(200, { observed: true });
      });
      return;
    }

    request.resume();
    if (action === "health") return reply(200, { ok: true });
    if (action === "events") return reply(200, events);
    if (action === "scenario") {
      scenario = name;
      if (
        name === "navigation_scheme_handler_and_return_action" ||
        name === "test_key_shows_google_map"
      ) {
        taskStates[FIXTURES.withCoords.taskId] = {
          status: "accepted",
          departedAt: null,
        };
      } else if (name === "trip_missing_coordinates") {
        taskStates[FIXTURES.missingCoords.taskId] = {
          status: "accepted",
          departedAt: null,
        };
      }
      return reply(200, { scenario });
    }
    if (action === "mark") {
      const event = record(
        "flow",
        request,
        { pathname: name, searchParams: new URLSearchParams() },
        "control",
      );
      event.status = 200;
      return reply(200, { marked: name });
    }
    if (action === "wait" && waits[name]) {
      const giveUpAt = Date.now() + waitMs;
      const look = () => {
        if (response.destroyed) return;
        const own = events.filter((event) => event.scenario === scenario);
        const served = waits[name](own);
        if (served || Date.now() >= giveUpAt) reply(200, { served });
        else setTimeout(look, 100);
      };
      return look();
    }
    if (action === "check" && SCENARIOS[name]) {
      return reply(200, checkScenario(name, events));
    }
    return reply(404, { error: "unknown control action" });
  }

  return { events, handlePublic, handleControl };
}

/* --------------------------------------------------------------------- CLI */

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

async function serve(env) {
  const service = createLocalService();
  const tls = {
    cert: readFileSync(env.DRIVER_ANDROID_TLS_CERT),
    key: readFileSync(env.DRIVER_ANDROID_TLS_KEY),
  };
  const publicServer = https.createServer(tls, service.handlePublic);
  // Chrome rejects system-store CAs for missing CT logs, so browser hosts get
  // a second CA added as a user CA inside the emulator.
  if (env.DRIVER_ANDROID_TLS_BROWSER_CERT) {
    for (const host of BROWSER_HOSTS) {
      publicServer.addContext(host, {
        cert: readFileSync(env.DRIVER_ANDROID_TLS_BROWSER_CERT),
        key: readFileSync(env.DRIVER_ANDROID_TLS_BROWSER_KEY),
      });
    }
  }
  await listen(publicServer, Number(env.DRIVER_ANDROID_TLS_PORT ?? 443), "::");
  await listen(
    http.createServer(service.handleControl),
    Number(env.DRIVER_ANDROID_CONTROL_PORT),
    "127.0.0.1",
  );
  console.log("driver android map local service is ready");
}

function readJsonIfExists(filePath) {
  if (!filePath || filePath === "-") return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readTextIfExists(filePath) {
  if (!filePath || filePath === "-" || !existsSync(filePath)) return "";
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function inspectHierarchyCli([inFile, outFile]) {
  const rawText = readTextIfExists(inFile);
  const result = inspectAndroidMapHierarchy(rawText);
  writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `hierarchy: format=${result.format} nodes=${result.nodeCount} map=${result.hasMapComponent} googleLabel=${result.hasGoogleMapLabel} noMapPrompt=${result.hasNoMapPrompt}`,
  );
}

function parseSchemeIntentCli([
  receiverTsvFile,
  dumpsysFile,
  handlerPkg,
  stop,
  provider,
  resolvedActivity,
  outFile,
]) {
  const parsed = parseSchemeIntentCapture({
    receiverTsv: readTextIfExists(receiverTsvFile),
    dumpsysText: readTextIfExists(dumpsysFile),
    handlerPackage: handlerPkg && handlerPkg !== "-" ? handlerPkg : "",
  });
  const payload = {
    ...parsed,
    stop: stop && stop !== "-" ? stop : null,
    provider: provider && provider !== "-" ? provider : null,
    resolvedActivity:
      resolvedActivity && resolvedActivity !== "-" ? resolvedActivity : null,
  };
  writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(
    `scheme-intent: stop=${payload.stop} provider=${payload.provider} captured=${payload.captured} source=${payload.source} coord=${payload.coordinate ?? "null"}`,
  );
}

function writeReceiptCli([
  buildFile,
  screenResultsFile,
  eventsFile,
  noKeyHierarchyFile,
  testKeyHierarchyFile,
  receiptFile,
]) {
  const ui = Object.fromEntries(
    readFileSync(screenResultsFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t")),
  );
  const receipt = buildReceipt({
    build: JSON.parse(readFileSync(buildFile, "utf8")),
    ui,
    events: JSON.parse(readFileSync(eventsFile, "utf8")),
    hierarchies: {
      noKey: readJsonIfExists(noKeyHierarchyFile),
      testKey: readJsonIfExists(testKeyHierarchyFile),
    },
  });
  writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
  for (const problem of receipt.buildProblems) {
    console.log(`BUILD PROBLEM: ${problem}`);
  }
  for (const item of receipt.scenarios) {
    console.log(
      `${item.passed ? "PASS" : "FAIL"} ${item.scenario} (screen ${item.screen}, requests ${item.server})` +
        item.problems.map((problem) => `\n     ${problem}`).join(""),
    );
  }
  if (!receipt.passed) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "serve") await serve(process.env);
  else if (command === "hosts") console.log(ALL_HOSTS.join("\n"));
  else if (command === "scenarios")
    console.log(Object.keys(SCENARIOS).join("\n"));
  else if (command === "inspect-hierarchy") inspectHierarchyCli(rest);
  else if (command === "parse-scheme-intent") parseSchemeIntentCli(rest);
  else if (command === "receipt") writeReceiptCli(rest);
  else {
    console.error(
      "usage: local-service.mjs serve|hosts|scenarios|inspect-hierarchy|parse-scheme-intent|receipt",
    );
    process.exitCode = 2;
  }
}
