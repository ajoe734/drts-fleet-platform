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
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import {
  FIXTURES,
  REFUSED_HOSTS,
  SIM_DRIVER,
  decodePng,
} from "../driver-native-ios-map/local-service.mjs";

export { FIXTURES, REFUSED_HOSTS, SIM_DRIVER };

export const TASK_ID = "DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-DEV-3";
export const PARENT_TASK_ID = "DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123";
export const BASELINE_ORIGIN_DEV_SHA =
  "e7b3ece6f3f72056b97247c319122f5852dd302a";
export const REQUIRED_ANCESTOR_SHAS = Object.freeze([
  "ad60ad3705c43ca1c2229b8c24e29a3d534655b7",
  "897540401c6ec0c6f245bce4bf05b276bc19fa97",
  "4e0fce4b9ed494d1f464df6245fc6531e2a43dd2",
]);

export const MARKER_SPECS = Object.freeze({
  pickup: Object.freeze({
    stop: "pickup",
    title: "1. 上車點",
    address: FIXTURES.withCoords.pickup.address,
    pinColor: "#34D399",
  }),
  dropoff: Object.freeze({
    stop: "dropoff",
    title: "2. 下車點",
    address: FIXTURES.withCoords.dropoff.address,
    pinColor: "#F87171",
  }),
});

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
const GOOGLE_MAPS_LOGCAT_DIAGNOSTIC_RE =
  /Google Maps Android API|MapsInitializer|AirMapRenderer|Google Play services (?:package|maps renderer) version|Authorization failure|API Key:|GoogleCertificatesRslt/i;
const MAESTRO_LOGCAT_NOISE_RE = /Maestro\s*:|Skipping invisible child/i;
const SECRET_LOGCAT_LINE_RE = /AIza|Bearer\s+/i;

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
const OVERLAY_CONTROL_CLASSES = new Set([
  "android.widget.ImageView",
  "android.widget.ImageButton",
  "android.widget.Button",
  "android.widget.TextView",
]);
const PIN_ROW_PICKUP_PATTERN = /^1\.\s*上車點\s*:/;
const PIN_ROW_DROPOFF_PATTERN = /^2\.\s*下車點\s*:/;

function boundsArea(bounds) {
  if (!bounds) return 0;
  return (
    Math.max(0, bounds.right - bounds.left) *
    Math.max(0, bounds.bottom - bounds.top)
  );
}

function boundsCenter(bounds) {
  return {
    x: (bounds.left + bounds.right) / 2,
    y: (bounds.top + bounds.bottom) / 2,
  };
}

function centerInsideBounds(inner, outer) {
  const { x, y } = boundsCenter(inner);
  return (
    x >= outer.left && x <= outer.right && y >= outer.top && y <= outer.bottom
  );
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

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
      nodeIndex: nodes.length,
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
    nodeIndex: out.length,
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

  const mapBounds = a11yMapBounds ?? nativeMapBounds;
  const rootBounds = nodes.find((node) => node.bounds !== null)?.bounds ?? null;
  const mapOverlayControls = [];
  const markerNodes = [];

  if (mapBounds !== null) {
    const mapArea = boundsArea(mapBounds);
    for (const node of nodes) {
      if (!node.bounds) continue;
      if (!centerInsideBounds(node.bounds, mapBounds)) continue;
      const area = boundsArea(node.bounds);

      if (OVERLAY_CONTROL_CLASSES.has(node.className) && area < mapArea) {
        mapOverlayControls.push({
          className: node.className,
          resourceId: node.resourceId,
          bounds: node.bounds,
        });
        continue;
      }

      if (area >= 0.9 * mapArea) continue;
      const candidates = [
        ...new Set([...node.accessibilityTexts, ...node.texts]),
      ];
      const matchesPickup = candidates.some(
        (label) =>
          label.includes(MARKER_SPECS.pickup.title) &&
          !PIN_ROW_PICKUP_PATTERN.test(label.trim()),
      );
      const matchesDropoff = candidates.some(
        (label) =>
          label.includes(MARKER_SPECS.dropoff.title) &&
          !PIN_ROW_DROPOFF_PATTERN.test(label.trim()),
      );
      if (!matchesPickup && !matchesDropoff) continue;

      const center = boundsCenter(node.bounds);
      const preferredLabel =
        node.accessibilityTexts.find(
          (label) =>
            (matchesPickup &&
              label.includes(MARKER_SPECS.pickup.title) &&
              !PIN_ROW_PICKUP_PATTERN.test(label.trim())) ||
            (matchesDropoff &&
              label.includes(MARKER_SPECS.dropoff.title) &&
              !PIN_ROW_DROPOFF_PATTERN.test(label.trim())),
        ) ??
        candidates[0] ??
        "";

      markerNodes.push({
        nodeIndex: node.nodeIndex,
        className: node.className,
        label: preferredLabel,
        bounds: node.bounds,
        centroid: {
          x: Math.round(center.x),
          y: Math.round(center.y),
        },
        matchesPickup,
        matchesDropoff,
      });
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
    mapBounds,
    rootBounds,
    mapOverlayControls,
    markerNodes,
  };
}

/* ------------------------------------------- Android map marker verification */

function findLargestColorCluster(mask, width, height, x0, y0) {
  const visited = new Uint8Array(width * height);
  const qx = new Int32Array(width * height);
  const qy = new Int32Array(width * height);
  let best = null;

  for (let ly = 0; ly < height; ly += 1) {
    for (let lx = 0; lx < width; lx += 1) {
      const start = ly * width + lx;
      if (!mask[start] || visited[start]) continue;
      let head = 0;
      let tail = 0;
      visited[start] = 1;
      qx[tail] = lx;
      qy[tail] = ly;
      tail += 1;

      let minX = lx;
      let maxX = lx;
      let minY = ly;
      let maxY = ly;
      let sumX = 0;
      let sumY = 0;
      let count = 0;

      while (head < tail) {
        const cx = qx[head];
        const cy = qy[head];
        head += 1;
        count += 1;
        sumX += cx + x0;
        sumY += cy + y0;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        if (cx + 1 < width) {
          const ni = cy * width + (cx + 1);
          if (mask[ni] && !visited[ni]) {
            visited[ni] = 1;
            qx[tail] = cx + 1;
            qy[tail] = cy;
            tail += 1;
          }
        }
        if (cx - 1 >= 0) {
          const ni = cy * width + (cx - 1);
          if (mask[ni] && !visited[ni]) {
            visited[ni] = 1;
            qx[tail] = cx - 1;
            qy[tail] = cy;
            tail += 1;
          }
        }
        if (cy + 1 < height) {
          const ni = (cy + 1) * width + cx;
          if (mask[ni] && !visited[ni]) {
            visited[ni] = 1;
            qx[tail] = cx;
            qy[tail] = cy + 1;
            tail += 1;
          }
        }
        if (cy - 1 >= 0) {
          const ni = (cy - 1) * width + cx;
          if (mask[ni] && !visited[ni]) {
            visited[ni] = 1;
            qx[tail] = cx;
            qy[tail] = cy - 1;
            tail += 1;
          }
        }
      }

      if (!best || count > best.pixels) {
        best = {
          pixels: count,
          width: maxX - minX + 1,
          height: maxY - minY + 1,
          bounds: {
            left: x0 + minX,
            top: y0 + minY,
            right: x0 + maxX + 1,
            bottom: y0 + maxY + 1,
          },
          centroid: {
            x: Math.round(sumX / count),
            y: Math.round(sumY / count),
          },
        };
      }
    }
  }
  return best;
}

function scanAndroidPinClusters(
  png,
  cropBounds,
  overlayRects,
  {
    effectiveScale = 1,
    minPinPixels = Math.round(100 * effectiveScale * effectiveScale),
    minPinDimensionPx = Math.round(10 * effectiveScale),
    minSeparationPx = Math.round(12 * effectiveScale),
  } = {},
) {
  const x0 = Math.max(0, Math.floor(cropBounds.left));
  const y0 = Math.max(0, Math.floor(cropBounds.top));
  const x1 = Math.min(png.width, Math.ceil(cropBounds.right));
  const y1 = Math.min(png.height, Math.ceil(cropBounds.bottom));
  const width = Math.max(0, x1 - x0);
  const height = Math.max(0, y1 - y0);
  const greenMask = new Uint8Array(width * height);
  const redMask = new Uint8Array(width * height);

  const clampedExcluded = overlayRects
    .map((rect) => ({
      left: Math.max(x0, Math.floor(rect.left)),
      top: Math.max(y0, Math.floor(rect.top)),
      right: Math.min(x1, Math.ceil(rect.right)),
      bottom: Math.min(y1, Math.ceil(rect.bottom)),
    }))
    .filter((rect) => rect.right > rect.left && rect.bottom > rect.top);

  let greenCount = 0;
  let redCount = 0;
  let excludedPixelCount = 0;

  for (let y = y0; y < y1; y += 1) {
    const rowOffset = (y - y0) * width;
    for (let x = x0; x < x1; x += 1) {
      let excluded = false;
      for (const rect of clampedExcluded) {
        if (
          x >= rect.left &&
          x < rect.right &&
          y >= rect.top &&
          y < rect.bottom
        ) {
          excluded = true;
          break;
        }
      }
      if (excluded) {
        excludedPixelCount += 1;
        continue;
      }
      const idx = (y * png.width + x) * 4;
      const r = png.pixels[idx];
      const g = png.pixels[idx + 1];
      const b = png.pixels[idx + 2];
      const a = png.pixels[idx + 3];
      if (a < 200) continue;
      // Pickup marker uses driverCanvasTheme.success (#34D399 dark / #0F7B5A light;
      // Android MapMarkerManager converts pinColor to HSV hue ~158-162 for GMS defaultMarker).
      if (r < 115 && g >= 100 && g - r >= 45 && b - r >= 25 && g >= b) {
        greenMask[rowOffset + (x - x0)] = 1;
        greenCount += 1;
        continue;
      }
      // Dropoff marker uses driverCanvasTheme.danger (#F87171 dark / #B42318 light;
      // Android MapMarkerManager converts pinColor to HSV hue ~0-4 for GMS defaultMarker).
      if (r >= 140 && r - g >= 50 && r - b >= 50) {
        redMask[rowOffset + (x - x0)] = 1;
        redCount += 1;
      }
    }
  }

  const pickupLargestCluster = findLargestColorCluster(
    greenMask,
    width,
    height,
    x0,
    y0,
  );
  const dropoffLargestCluster = findLargestColorCluster(
    redMask,
    width,
    height,
    x0,
    y0,
  );
  const pickupCentroid = pickupLargestCluster?.centroid ?? null;
  const dropoffCentroid = dropoffLargestCluster?.centroid ?? null;
  const centroidDistancePx =
    pickupCentroid && dropoffCentroid
      ? Math.hypot(
          pickupCentroid.x - dropoffCentroid.x,
          pickupCentroid.y - dropoffCentroid.y,
        )
      : 0;
  const pickupFound = Boolean(
    pickupLargestCluster &&
    pickupLargestCluster.pixels >= minPinPixels &&
    pickupLargestCluster.width >= minPinDimensionPx &&
    pickupLargestCluster.height >= minPinDimensionPx,
  );
  const dropoffFound = Boolean(
    dropoffLargestCluster &&
    dropoffLargestCluster.pixels >= minPinPixels &&
    dropoffLargestCluster.width >= minPinDimensionPx &&
    dropoffLargestCluster.height >= minPinDimensionPx,
  );
  const separated = Boolean(
    pickupFound &&
    dropoffFound &&
    pickupCentroid &&
    dropoffCentroid &&
    centroidDistancePx >= minSeparationPx,
  );
  return {
    cropBounds: { left: x0, top: y0, right: x1, bottom: y1 },
    excludedRegions: clampedExcluded,
    excludedPixelCount,
    effectiveScale: Number(effectiveScale.toFixed(2)),
    pickupGreenPixels: greenCount,
    dropoffRedPixels: redCount,
    pickupLargestCluster,
    dropoffLargestCluster,
    pickupCentroid,
    dropoffCentroid,
    centroidDistancePx: Number(centroidDistancePx.toFixed(1)),
    separated,
    minPinPixels,
    minPinDimensionPx,
    minSeparationPx,
    pickupFound,
    dropoffFound,
    passed: pickupFound && dropoffFound && separated,
  };
}

export function inspectGoogleMapsLogcat(
  logcatText = "",
  { expectedSyntheticKey = TEST_GOOGLE_MAPS_KEY, logcatPath = null } = {},
) {
  const text = typeof logcatText === "string" ? logcatText : "";
  const present = text.trim().length > 0;
  const sha256 = present ? sha256Hex(Buffer.from(text, "utf8")) : null;
  if (!present) {
    return {
      present: false,
      path: logcatPath ?? null,
      sha256: null,
      authorizationFailure: false,
      matchedSyntheticKey: false,
      renderer: null,
      gmsPackageVersion: null,
      mapsRendererVersion: null,
      matchedLines: [],
    };
  }

  const lines = text.split(/\r?\n/);
  const filteredLines = lines.filter(
    (line) => !MAESTRO_LOGCAT_NOISE_RE.test(line),
  );
  const filteredText = filteredLines.join("\n");
  const authorizationFailure =
    /Google Maps Android API[^\n]*Authorization failure/i.test(filteredText);

  const safeExpectedKey =
    typeof expectedSyntheticKey === "string" ? expectedSyntheticKey.trim() : "";
  const matchedSyntheticKey =
    safeExpectedKey.length > 0 &&
    !safeExpectedKey.startsWith("AIza") &&
    filteredLines.some(
      (line) => /API Key:/i.test(line) && line.includes(safeExpectedKey),
    );

  const rendererMatch =
    /loadedRenderer:\s*(LEGACY|LATEST)/i.exec(filteredText) ??
    /AirMapRenderer:\s*(LEGACY|LATEST)/i.exec(filteredText);
  const gmsMatch = /Google Play services package version:\s*(\d+)/i.exec(
    filteredText,
  );
  const mapsRendererMatch =
    /Google Play services maps renderer version[^:]*:\s*(\d+)/i.exec(
      filteredText,
    );

  const matchedLines = [];
  for (const line of filteredLines) {
    if (SECRET_LOGCAT_LINE_RE.test(line)) continue;
    if (GOOGLE_MAPS_LOGCAT_DIAGNOSTIC_RE.test(line)) {
      matchedLines.push(line.trim());
      if (matchedLines.length >= 12) break;
    }
  }

  return {
    present: true,
    path: logcatPath ?? null,
    sha256,
    authorizationFailure,
    matchedSyntheticKey,
    renderer: rendererMatch ? rendererMatch[1].toUpperCase() : null,
    gmsPackageVersion: gmsMatch ? gmsMatch[1] : null,
    mapsRendererVersion: mapsRendererMatch ? mapsRendererMatch[1] : null,
    matchedLines,
  };
}

function emptyInspectedEvidence() {
  return {
    hierarchy: { path: null, sha256: null },
    screenshot: { path: null, sha256: null },
    logcat: { path: null, sha256: null },
  };
}

function emptyMarkerResult(stop, inspectedEvidence = null) {
  return {
    stop,
    expectedTitle: MARKER_SPECS[stop].title,
    expectedPinColor: MARKER_SPECS[stop].pinColor,
    found: false,
    status: "not_observed",
    source: "none",
    evidencePath: null,
    evidenceSha256: null,
    inspectedEvidence: inspectedEvidence ?? emptyInspectedEvidence(),
    label: null,
    bounds: null,
    centroid: null,
    cluster: null,
  };
}

function buildNativeMarkerResult(
  stop,
  node,
  evidencePath,
  evidenceSha256,
  inspectedEvidence = null,
) {
  return {
    stop,
    expectedTitle: MARKER_SPECS[stop].title,
    expectedPinColor: MARKER_SPECS[stop].pinColor,
    found: true,
    status: "verified",
    source: "native_accessibility_node",
    evidencePath,
    evidenceSha256,
    inspectedEvidence: inspectedEvidence ?? emptyInspectedEvidence(),
    label: node.label,
    bounds: node.bounds,
    centroid: node.centroid,
    cluster: null,
  };
}

function buildScreenshotMarkerResult(
  stop,
  cluster,
  evidencePath,
  evidenceSha256,
  inspectedEvidence = null,
) {
  return {
    stop,
    expectedTitle: MARKER_SPECS[stop].title,
    expectedPinColor: MARKER_SPECS[stop].pinColor,
    found: true,
    status: "verified",
    source: "screenshot_pin_analysis",
    evidencePath,
    evidenceSha256,
    inspectedEvidence: inspectedEvidence ?? emptyInspectedEvidence(),
    label: null,
    bounds: cluster.bounds,
    centroid: cluster.centroid,
    cluster: {
      pixels: cluster.pixels,
      width: cluster.width,
      height: cluster.height,
    },
  };
}

export function analyzeAndroidMapMarkers({
  hierarchyText = "",
  hierarchy = null,
  hierarchyPath = null,
  hierarchySha256 = null,
  screenshotBuffer = null,
  screenshotPath = null,
  logcatText = "",
  logcatPath = null,
  events = [],
  minPinPixels,
  minPinDimensionPx,
  minSeparationPx,
} = {}) {
  const hasHierarchyText =
    typeof hierarchyText === "string" && hierarchyText.trim().length > 0;
  const resolvedHierarchySha256 = hasHierarchyText
    ? sha256Hex(Buffer.from(hierarchyText, "utf8"))
    : typeof hierarchySha256 === "string" && SHA256_HEX.test(hierarchySha256)
      ? hierarchySha256.toLowerCase()
      : null;

  const hasScreenshotBuffer =
    Buffer.isBuffer(screenshotBuffer) && screenshotBuffer.length > 0;
  const resolvedScreenshotSha256 = hasScreenshotBuffer
    ? sha256Hex(screenshotBuffer)
    : null;

  const googleMapsDiagnostic = inspectGoogleMapsLogcat(logcatText, {
    logcatPath,
  });

  const parsedHierarchy =
    hierarchy ??
    (hasHierarchyText ? inspectAndroidMapHierarchy(hierarchyText) : null);

  const flowPickupA11y = events.some(
    (event) => event.caller === "flow" && event.path === "marker_pickup_a11y",
  );
  const flowDropoffA11y = events.some(
    (event) => event.caller === "flow" && event.path === "marker_dropoff_a11y",
  );

  const mapViewPresent = Boolean(
    parsedHierarchy?.hasMapComponent && parsedHierarchy?.mapBounds,
  );
  const markerNodes = Array.isArray(parsedHierarchy?.markerNodes)
    ? parsedHierarchy.markerNodes
    : [];
  const pickupCandidates = mapViewPresent
    ? markerNodes.filter((node) => node.matchesPickup)
    : [];
  const dropoffCandidates = mapViewPresent
    ? markerNodes.filter((node) => node.matchesDropoff)
    : [];

  let bestDistinctPair = null;
  for (const pNode of pickupCandidates) {
    for (const dNode of dropoffCandidates) {
      if (pNode.nodeIndex === dNode.nodeIndex) continue;
      const distance = Math.hypot(
        pNode.centroid.x - dNode.centroid.x,
        pNode.centroid.y - dNode.centroid.y,
      );
      if (!bestDistinctPair || distance > bestDistinctPair.distance) {
        bestDistinctPair = { pickup: pNode, dropoff: dNode, distance };
      }
    }
  }

  const rootBounds = parsedHierarchy?.rootBounds ?? null;
  const rootW = rootBounds ? rootBounds.right - rootBounds.left : 0;
  const rootH = rootBounds ? rootBounds.bottom - rootBounds.top : 0;
  const nodeScale =
    rootW > 0 && rootH > 0
      ? Math.max(1, Math.min(rootW / 420, rootH / 800))
      : 1;
  const resolvedNodeMinSeparationPx =
    minSeparationPx ?? Math.round(12 * nodeScale);

  const accessibilityTree = {
    mapViewPresent,
    pickupCandidateCount: pickupCandidates.length,
    dropoffCandidateCount: dropoffCandidates.length,
    distinctPairFound: bestDistinctPair !== null,
    centroidDistancePx: bestDistinctPair
      ? Number(bestDistinctPair.distance.toFixed(1))
      : 0,
    minSeparationPx: resolvedNodeMinSeparationPx,
    source: {
      flowPickupA11y,
      flowDropoffA11y,
      treePickupA11y: pickupCandidates.length > 0,
      treeDropoffA11y: dropoffCandidates.length > 0,
    },
  };

  const evidenceFiles = {
    hierarchy: {
      path: hierarchyPath ?? null,
      sha256: resolvedHierarchySha256,
    },
    screenshot: {
      path: screenshotPath ?? null,
      sha256: resolvedScreenshotSha256,
    },
    logcat: {
      path: logcatPath ?? null,
      sha256: googleMapsDiagnostic.sha256,
    },
  };

  const nativeProblems = [];
  if (
    pickupCandidates.length > 0 &&
    dropoffCandidates.length > 0 &&
    !bestDistinctPair
  ) {
    nativeProblems.push(
      "native pickup and dropoff marker labels matched the same UI node (double-counting rejected)",
    );
  }
  if (
    bestDistinctPair &&
    bestDistinctPair.distance < resolvedNodeMinSeparationPx
  ) {
    nativeProblems.push(
      `native pickup and dropoff marker nodes overlap (distance ${bestDistinctPair.distance.toFixed(1)}px < ${resolvedNodeMinSeparationPx}px)`,
    );
  }

  if (
    bestDistinctPair &&
    bestDistinctPair.distance >= resolvedNodeMinSeparationPx
  ) {
    return {
      method: "native_accessibility_node",
      pickupFound: true,
      dropoffFound: true,
      distinctMarkers: true,
      separated: true,
      centroidDistancePx: Number(bestDistinctPair.distance.toFixed(1)),
      passed: true,
      unobservedCause: null,
      pickup: buildNativeMarkerResult(
        "pickup",
        bestDistinctPair.pickup,
        hierarchyPath ?? null,
        resolvedHierarchySha256,
        evidenceFiles,
      ),
      dropoff: buildNativeMarkerResult(
        "dropoff",
        bestDistinctPair.dropoff,
        hierarchyPath ?? null,
        resolvedHierarchySha256,
        evidenceFiles,
      ),
      evidenceFiles,
      googleMapsDiagnostic,
      accessibilityTree,
      screenshotAnalysis: null,
      problems: [],
    };
  }

  // Fallback: map-scoped screenshot pin cluster analysis (never scans outside mapBounds).
  const problems = [...nativeProblems];
  let screenshotAnalysis = null;

  if (!hasScreenshotBuffer) {
    screenshotAnalysis = { skipped: true, reason: "missing_screenshot" };
    problems.push("screenshot evidence is missing or empty");
  } else if (!parsedHierarchy || !(parsedHierarchy.nodeCount > 0)) {
    screenshotAnalysis = { skipped: true, reason: "missing_hierarchy" };
    problems.push("UI hierarchy is missing or empty");
  } else if (!parsedHierarchy.hasMapComponent) {
    screenshotAnalysis = { skipped: true, reason: "missing_map_node" };
    problems.push("map component node is missing from hierarchy");
  } else if (
    !parsedHierarchy.mapBounds ||
    !rootBounds ||
    rootW <= 0 ||
    rootH <= 0
  ) {
    screenshotAnalysis = { skipped: true, reason: "missing_map_bounds" };
    problems.push("map bounds or root bounds are missing from hierarchy");
  } else {
    let png;
    try {
      png = decodePng(screenshotBuffer);
    } catch (error) {
      screenshotAnalysis = {
        skipped: true,
        reason: "invalid_screenshot_png",
        error: error instanceof Error ? error.message : String(error),
      };
      problems.push(
        `screenshot PNG could not be decoded (${screenshotAnalysis.error})`,
      );
    }

    if (png) {
      const scaleX = png.width / rootW;
      const scaleY = png.height / rootH;
      const cropBounds = {
        left: Math.max(
          0,
          (parsedHierarchy.mapBounds.left - rootBounds.left) * scaleX,
        ),
        top: Math.max(
          0,
          (parsedHierarchy.mapBounds.top - rootBounds.top) * scaleY,
        ),
        right: Math.min(
          png.width,
          (parsedHierarchy.mapBounds.right - rootBounds.left) * scaleX,
        ),
        bottom: Math.min(
          png.height,
          (parsedHierarchy.mapBounds.bottom - rootBounds.top) * scaleY,
        ),
      };

      if (
        cropBounds.right <= cropBounds.left ||
        cropBounds.bottom <= cropBounds.top
      ) {
        screenshotAnalysis = { skipped: true, reason: "empty_map_bounds" };
        problems.push("mapped crop bounds for map view are empty");
      } else {
        const effectiveScale = Math.max(
          1,
          Math.min(scaleX, scaleY),
          Math.min(png.width / 420, png.height / 800),
        );
        const padPx = Math.round(4 * effectiveScale);
        const overlayRects = (parsedHierarchy.mapOverlayControls ?? []).map(
          (ctrl) => ({
            left: (ctrl.bounds.left - rootBounds.left) * scaleX - padPx,
            top: (ctrl.bounds.top - rootBounds.top) * scaleY - padPx,
            right: (ctrl.bounds.right - rootBounds.left) * scaleX + padPx,
            bottom: (ctrl.bounds.bottom - rootBounds.top) * scaleY + padPx,
          }),
        );

        const clusterOpts = { effectiveScale };
        if (minPinPixels !== undefined) clusterOpts.minPinPixels = minPinPixels;
        if (minPinDimensionPx !== undefined) {
          clusterOpts.minPinDimensionPx = minPinDimensionPx;
        }
        if (minSeparationPx !== undefined) {
          clusterOpts.minSeparationPx = minSeparationPx;
        }
        screenshotAnalysis = scanAndroidPinClusters(
          png,
          cropBounds,
          overlayRects,
          clusterOpts,
        );

        if (screenshotAnalysis.passed) {
          return {
            method: "screenshot_pin_analysis",
            pickupFound: true,
            dropoffFound: true,
            distinctMarkers: true,
            separated: true,
            centroidDistancePx: screenshotAnalysis.centroidDistancePx,
            passed: true,
            unobservedCause: null,
            pickup: buildScreenshotMarkerResult(
              "pickup",
              screenshotAnalysis.pickupLargestCluster,
              screenshotPath ?? null,
              resolvedScreenshotSha256,
              evidenceFiles,
            ),
            dropoff: buildScreenshotMarkerResult(
              "dropoff",
              screenshotAnalysis.dropoffLargestCluster,
              screenshotPath ?? null,
              resolvedScreenshotSha256,
              evidenceFiles,
            ),
            evidenceFiles,
            googleMapsDiagnostic,
            accessibilityTree,
            screenshotAnalysis,
            problems: [],
          };
        }

        if (
          screenshotAnalysis.pickupFound &&
          screenshotAnalysis.dropoffFound &&
          !screenshotAnalysis.separated
        ) {
          problems.push(
            `screenshot pickup and dropoff pin clusters overlap (distance ${screenshotAnalysis.centroidDistancePx}px < ${screenshotAnalysis.minSeparationPx}px)`,
          );
        }
      }
    }
  }

  let pickupResult = emptyMarkerResult("pickup", evidenceFiles);
  let dropoffResult = emptyMarkerResult("dropoff", evidenceFiles);

  if (pickupCandidates.length > 0 && dropoffCandidates.length === 0) {
    pickupResult = buildNativeMarkerResult(
      "pickup",
      pickupCandidates[0],
      hierarchyPath ?? null,
      resolvedHierarchySha256,
      evidenceFiles,
    );
  } else if (dropoffCandidates.length > 0 && pickupCandidates.length === 0) {
    dropoffResult = buildNativeMarkerResult(
      "dropoff",
      dropoffCandidates[0],
      hierarchyPath ?? null,
      resolvedHierarchySha256,
      evidenceFiles,
    );
  } else if (bestDistinctPair) {
    pickupResult = buildNativeMarkerResult(
      "pickup",
      bestDistinctPair.pickup,
      hierarchyPath ?? null,
      resolvedHierarchySha256,
      evidenceFiles,
    );
    dropoffResult = buildNativeMarkerResult(
      "dropoff",
      bestDistinctPair.dropoff,
      hierarchyPath ?? null,
      resolvedHierarchySha256,
      evidenceFiles,
    );
  }

  if (!pickupResult.found && screenshotAnalysis?.pickupFound) {
    pickupResult = buildScreenshotMarkerResult(
      "pickup",
      screenshotAnalysis.pickupLargestCluster,
      screenshotPath ?? null,
      resolvedScreenshotSha256,
      evidenceFiles,
    );
  }
  if (!dropoffResult.found && screenshotAnalysis?.dropoffFound) {
    dropoffResult = buildScreenshotMarkerResult(
      "dropoff",
      screenshotAnalysis.dropoffLargestCluster,
      screenshotPath ?? null,
      resolvedScreenshotSha256,
      evidenceFiles,
    );
  }

  if (!pickupResult.found) {
    problems.push(
      "pickup marker (1. 上車點) was not observed inside map bounds",
    );
  }
  if (!dropoffResult.found) {
    problems.push(
      "dropoff marker (2. 下車點) was not observed inside map bounds",
    );
  }

  const isSyntheticKeyAuthFailure =
    !pickupResult.found &&
    !dropoffResult.found &&
    googleMapsDiagnostic.authorizationFailure &&
    googleMapsDiagnostic.matchedSyntheticKey;
  const unobservedCause = isSyntheticKeyAuthFailure
    ? "synthetic_key_google_maps_authorization_failure"
    : "unobserved_without_auth_failure";
  if (isSyntheticKeyAuthFailure) {
    problems.push(
      "Google Maps Android API rejected the synthetic non-real test key with Authorization failure (no tiles or markers rendered)",
    );
  }

  const distinctMarkers = Boolean(
    pickupResult.found &&
    dropoffResult.found &&
    (bestDistinctPair !== null ||
      (screenshotAnalysis?.pickupFound && screenshotAnalysis?.dropoffFound)),
  );
  const separated = Boolean(
    (bestDistinctPair &&
      bestDistinctPair.distance >= resolvedNodeMinSeparationPx) ||
    screenshotAnalysis?.separated === true,
  );
  const centroidDistancePx = bestDistinctPair
    ? Number(bestDistinctPair.distance.toFixed(1))
    : (screenshotAnalysis?.centroidDistancePx ?? 0);

  return {
    method: "not_observed",
    pickupFound: pickupResult.found,
    dropoffFound: dropoffResult.found,
    distinctMarkers,
    separated,
    centroidDistancePx,
    passed: false,
    unobservedCause,
    pickup: pickupResult,
    dropoff: dropoffResult,
    evidenceFiles,
    googleMapsDiagnostic,
    accessibilityTree,
    screenshotAnalysis,
    problems,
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
  const mapComponentPassed = read.problems.length === 0;
  const markerProblemStart = read.problems.length;
  const markers = options.markers ?? null;
  if (!markers) {
    read.problems.push(
      "testKey build marker verification evidence is missing (expected both pickup and dropoff markers inside map bounds)",
    );
  } else {
    if (markers.pickupFound !== true || markers.pickup?.found !== true) {
      read.problems.push(
        "testKey build did not verify pickup marker (1. 上車點) inside map bounds",
      );
    }
    if (markers.dropoffFound !== true || markers.dropoff?.found !== true) {
      read.problems.push(
        "testKey build did not verify dropoff marker (2. 下車點) inside map bounds",
      );
    }
    if (markers.distinctMarkers !== true) {
      read.problems.push(
        "testKey build did not confirm pickup and dropoff are distinct markers",
      );
    }
    if (markers.separated !== true) {
      read.problems.push(
        "testKey build did not confirm pickup and dropoff markers are separated",
      );
    }
    if (
      markers.method !== "native_accessibility_node" &&
      markers.method !== "screenshot_pin_analysis"
    ) {
      read.problems.push(
        `testKey build marker verification method was "${markers.method ?? "none"}"`,
      );
    }
    if (markers.passed !== true) {
      read.problems.push("testKey build marker verification did not pass");
    }
    const pickupSha = String(markers.pickup?.evidenceSha256 ?? "");
    const dropoffSha = String(markers.dropoff?.evidenceSha256 ?? "");
    if (!SHA256_HEX.test(pickupSha)) {
      read.problems.push(
        "testKey build pickup marker evidenceSha256 is missing or invalid",
      );
    }
    if (!SHA256_HEX.test(dropoffSha)) {
      read.problems.push(
        "testKey build dropoff marker evidenceSha256 is missing or invalid",
      );
    }
    if (Array.isArray(markers.problems)) {
      for (const problem of markers.problems) {
        read.problems.push(`marker: ${problem}`);
      }
    }
  }
  const markerVerificationPassed = read.problems.length === markerProblemStart;
  return {
    ...finish(read, { order }),
    mapComponentPassed,
    markerVerificationPassed,
  };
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
      "使用測試假金鑰的版本其 APK 內含該設定、畫面標示 Google 地圖、出現地圖元件，且地圖範圍內可辨識分離的上下車兩個標記（具證據來源與雜湊）",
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
    ...(typeof result.mapComponentPassed === "boolean"
      ? {
          mapComponentPassed: result.mapComponentPassed && refused.length === 0,
        }
      : {}),
    ...(typeof result.markerVerificationPassed === "boolean"
      ? { markerVerificationPassed: result.markerVerificationPassed }
      : {}),
    passed: result.passed && refused.length === 0,
  };
}

/* ----------------------------------------------------------------- receipt */

export function isKnownSyntheticKeyAuthLimitation(receipt) {
  if (!receipt || typeof receipt !== "object") return false;
  // 1. Receipt must remain failed (never guess pass).
  if (receipt.passed !== false) return false;
  // 2. Zero build problems.
  if (
    !Array.isArray(receipt.buildProblems) ||
    receipt.buildProblems.length > 0
  ) {
    return false;
  }
  // 3. Test-key build must explicitly be the synthetic non-real key.
  const testKeyBuild = receipt.builds?.testKey;
  if (
    testKeyBuild?.googleMapsKeyMode !== "synthetic_test_key" ||
    testKeyBuild?.googleMapsKeyMatchesSynthetic !== true
  ) {
    return false;
  }
  // 4. All 5 other scenarios must exist and pass completely.
  if (!Array.isArray(receipt.scenarios)) return false;
  const otherNames = Object.keys(SCENARIOS).filter(
    (name) => name !== "test_key_shows_google_map",
  );
  for (const name of otherNames) {
    const entry = receipt.scenarios.find((s) => s?.scenario === name);
    if (
      !entry ||
      entry.passed !== true ||
      entry.screen !== "passed" ||
      entry.server !== "passed"
    ) {
      return false;
    }
  }
  // 5. Scenario 6 screen and map component must pass, only marker verification failed, and no refused host was hit.
  const testKeyScenario = receipt.scenarios.find(
    (s) => s?.scenario === "test_key_shows_google_map",
  );
  if (
    !testKeyScenario ||
    testKeyScenario.screen !== "passed" ||
    testKeyScenario.mapComponentPassed !== true ||
    testKeyScenario.markerVerificationPassed !== false ||
    !Array.isArray(testKeyScenario.problems) ||
    testKeyScenario.problems.some((problem) =>
      String(problem).includes("unexpected host was used"),
    )
  ) {
    return false;
  }
  // 6. Both markers must be absent (1-of-2 marker missing is ALWAYS rejected).
  const markers = receipt.markers;
  if (
    !markers ||
    markers.passed !== false ||
    markers.method !== "not_observed" ||
    markers.pickupFound !== false ||
    markers.dropoffFound !== false ||
    markers.pickup?.found !== false ||
    markers.dropoff?.found !== false
  ) {
    return false;
  }
  // 7. Complete hierarchy & screenshot evidence with 0 pickup/dropoff pixels inside mapBounds.
  const hierarchySha = String(markers.evidenceFiles?.hierarchy?.sha256 ?? "");
  const screenshotSha = String(markers.evidenceFiles?.screenshot?.sha256 ?? "");
  const shotAnalysis = markers.screenshotAnalysis;
  if (
    !SHA256_HEX.test(hierarchySha) ||
    !SHA256_HEX.test(screenshotSha) ||
    !shotAnalysis ||
    shotAnalysis.skipped === true ||
    shotAnalysis.pickupGreenPixels !== 0 ||
    shotAnalysis.dropoffRedPixels !== 0
  ) {
    return false;
  }
  // 8. Logcat must prove Google Maps Android API Authorization failure for the synthetic key with a SHA-256 hash.
  const diag = markers.googleMapsDiagnostic;
  const logcatSha = String(diag?.sha256 ?? "");
  if (
    !diag ||
    diag.authorizationFailure !== true ||
    diag.matchedSyntheticKey !== true ||
    !SHA256_HEX.test(logcatSha)
  ) {
    return false;
  }
  return true;
}

function defaultUnobservedMarkers() {
  return {
    method: "not_observed",
    pickupFound: false,
    dropoffFound: false,
    distinctMarkers: false,
    separated: false,
    centroidDistancePx: 0,
    passed: false,
    unobservedCause: "unobserved_without_auth_failure",
    pickup: emptyMarkerResult("pickup"),
    dropoff: emptyMarkerResult("dropoff"),
    evidenceFiles: emptyInspectedEvidence(),
    googleMapsDiagnostic: inspectGoogleMapsLogcat(""),
    accessibilityTree: null,
    screenshotAnalysis: null,
    problems: ["marker verification was not executed"],
  };
}

export function buildReceipt({
  build,
  ui = {},
  events = [],
  hierarchies = {},
  markers = null,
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
    const server = checkScenario(name, events, { build, hierarchies, markers });
    const screen = ui[name] ?? "not_run";
    return {
      scenario: name,
      acceptance: server.acceptance,
      screen,
      server: server.passed ? "passed" : "failed",
      ...(typeof server.mapComponentPassed === "boolean"
        ? { mapComponentPassed: server.mapComponentPassed }
        : {}),
      ...(typeof server.markerVerificationPassed === "boolean"
        ? { markerVerificationPassed: server.markerVerificationPassed }
        : {}),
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

  const resolvedMarkers = markers ?? defaultUnobservedMarkers();
  const receipt = {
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
    markers: resolvedMarkers,
    markerVerificationStatus: "failed",
    notVerified: { ...NOT_VERIFIED },
    buildProblems,
    scenarios,
    passed:
      buildProblems.length === 0 &&
      scenarios.every((scenario) => scenario.passed),
  };
  receipt.markerVerificationStatus =
    resolvedMarkers.passed === true
      ? "verified"
      : isKnownSyntheticKeyAuthLimitation(receipt)
        ? "unobserved_synthetic_key_auth_failure"
        : "failed";
  return receipt;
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

function readBufferIfExists(filePath) {
  if (!filePath || filePath === "-" || !existsSync(filePath)) return null;
  try {
    return readFileSync(filePath);
  } catch {
    return null;
  }
}

function inspectHierarchyCli([inFile, outFile]) {
  const rawText = readTextIfExists(inFile);
  const result = inspectAndroidMapHierarchy(rawText);
  writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `hierarchy: format=${result.format} nodes=${result.nodeCount} map=${result.hasMapComponent} googleLabel=${result.hasGoogleMapLabel} noMapPrompt=${result.hasNoMapPrompt} markerNodes=${result.markerNodes.length}`,
  );
}

function inspectMarkersCli([
  hierarchyFile,
  screenshotFile,
  eventsFile,
  outFile,
  logcatFile,
]) {
  const hierarchyText = readTextIfExists(hierarchyFile);
  const screenshotBuffer = readBufferIfExists(screenshotFile);
  const logcatText = readTextIfExists(logcatFile);
  const allEvents = readJsonIfExists(eventsFile);
  const events = Array.isArray(allEvents)
    ? allEvents.filter(
        (event) => event.scenario === "test_key_shows_google_map",
      )
    : [];
  const hierarchyPath =
    hierarchyFile && hierarchyFile !== "-"
      ? `hierarchies/${basename(hierarchyFile)}`
      : null;
  const screenshotPath =
    screenshotFile && screenshotFile !== "-"
      ? `screens/${basename(screenshotFile)}`
      : null;
  const logcatPath =
    logcatFile && logcatFile !== "-"
      ? `hierarchies/${basename(logcatFile)}`
      : null;

  const result = analyzeAndroidMapMarkers({
    hierarchyText,
    hierarchyPath,
    screenshotBuffer,
    screenshotPath,
    logcatText,
    logcatPath,
    events,
  });
  writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `markers: method=${result.method} pickup=${result.pickupFound} dropoff=${result.dropoffFound} distinct=${result.distinctMarkers} separated=${result.separated} passed=${result.passed} authFailure=${result.googleMapsDiagnostic.authorizationFailure}`,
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

function writeReceiptCli(args) {
  let allowSyntheticKeyAuthUnobserved = false;
  const positional = [];
  for (const arg of args) {
    if (arg === "--allow-synthetic-key-auth-unobserved") {
      allowSyntheticKeyAuthUnobserved = true;
    } else {
      positional.push(arg);
    }
  }
  const [
    buildFile,
    screenResultsFile,
    eventsFile,
    noKeyHierarchyFile,
    testKeyHierarchyFile,
    receiptFile,
    markersFile,
  ] = positional;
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
    markers: readJsonIfExists(markersFile),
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
  if (!receipt.passed) {
    if (
      allowSyntheticKeyAuthUnobserved &&
      isKnownSyntheticKeyAuthLimitation(receipt)
    ) {
      console.log(
        `MISSING EVIDENCE (synthetic key auth failure): markers.passed=false, receipt.passed=false, markerVerificationStatus=${receipt.markerVerificationStatus}; exiting 0 solely because Google Maps Android API rejected the synthetic non-real key with Authorization failure and all other checks passed.`,
      );
    } else {
      process.exitCode = 1;
    }
  }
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
  else if (command === "inspect-markers") inspectMarkersCli(rest);
  else if (command === "parse-scheme-intent") parseSchemeIntentCli(rest);
  else if (command === "receipt") writeReceiptCli(rest);
  else {
    console.error(
      "usage: local-service.mjs serve|hosts|scenarios|inspect-hierarchy|inspect-markers|parse-scheme-intent|receipt",
    );
    process.exitCode = 2;
  }
}
