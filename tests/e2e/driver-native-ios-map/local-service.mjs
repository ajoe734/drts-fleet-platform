/**
 * Local stand-in for everything outside the driver App in the iPhone
 * simulator check: device registration, feature flags, identity context,
 * platform presence, driver tasks, task views, owned order details, task
 * depart action, location heartbeats, and the simulated Google Maps web
 * navigation target. It also records request order, checks every scenario,
 * analyzes marker visibility (accessibility tree first, PNG pin fallback),
 * and writes receipt.json.
 *
 * Everything is synthetic. Zero external npm dependencies: runs under bare Node
 * on the macOS runner. No tokens, registration codes, or phone numbers are
 * recorded in events or receipts.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

export const TASK_ID = "DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123-DEV";
export const PARENT_TASK_ID = "DRIVER-TRIP-NATIVE-MAP-AND-NAVIGATION-20261123";
export const BASELINE_ORIGIN_DEV_SHA =
  "647773ad3aefe6a025637c1072f932d282bed04d";

export const BUILD_VARIANTS = Object.freeze([
  "apple_map",
  "google_map_test_key",
]);

export const HOSTS = Object.freeze({
  api: "api.driver-ios.test",
  googleNav: "www.google.com",
});
/** Mapped to loopback before building the App. */
export const API_HOSTS = Object.freeze([HOSTS.api]);
/** Mapped to loopback only AFTER build-app and Maestro download complete. */
export const POST_BUILD_HOSTS = Object.freeze([HOSTS.googleNav]);
/** Refused if contacted during any scenario (real backend hosts). */
export const REFUSED_HOSTS = Object.freeze([
  "api.smarttransport.tw",
  "drts-api-kdhu6wzufa-uc.a.run.app",
]);

export const SIM_DRIVER = Object.freeze({
  driverId: "sim-driver-1",
  vehicleId: "sim-vehicle-1",
  registrationContact: "0900000123",
  registrationCode: "654321",
  bindingId: "sim-binding-1",
});

export const FIXTURES = Object.freeze({
  withCoords: Object.freeze({
    taskId: "sim-task-with-coords",
    orderId: "sim-order-with-coords",
    orderNo: "SIM-ORD-0001",
    pickup: Object.freeze({
      address: "台北市信義區市府路 45 號（模擬上車點）",
      lat: 25.033964,
      lng: 121.564468,
    }),
    dropoff: Object.freeze({
      address: "台北市中正區北平西路 3 號（模擬下車點）",
      lat: 25.047924,
      lng: 121.517081,
    }),
  }),
  missingCoords: Object.freeze({
    taskId: "sim-task-missing-coords",
    orderId: "sim-order-missing-coords",
    orderNo: "SIM-ORD-0002",
    pickup: Object.freeze({
      address: "新北市板橋區縣民大道二段 7 號（模擬缺座標上車點）",
      lat: null,
      lng: null,
    }),
    dropoff: Object.freeze({
      address: "新北市中和區中山路二段 291 號（模擬缺座標下車點）",
      lat: null,
      lng: null,
    }),
  }),
});

export const EXPECTED_GOOGLE_PICKUP_DESTINATION = `${FIXTURES.withCoords.pickup.lat},${FIXTURES.withCoords.pickup.lng}`;
export const EXPECTED_APPLE_DROPOFF_COORDINATE = Object.freeze({
  latitude: FIXTURES.withCoords.dropoff.lat,
  longitude: FIXTURES.withCoords.dropoff.lng,
});

const FIXED_CREATED_AT = "2026-12-25T00:00:00.000Z";
const PICKUP_MARKER_TEXT = "1. 上車點";
const DROPOFF_MARKER_TEXT = "2. 下車點";
const MAP_VIEW_A11Y_LABEL = "停靠點地圖";

const NOT_VERIFIED = Object.freeze({
  physicalDevice: "unverified",
  releaseSigning: "unverified",
  realGoogleMapsKey: "unverified",
  googleMapsTiles: "unverified",
  androidNoMapCoordinateNavigation: "unverified",
});

const APPLE_COORD_TOLERANCE_DEG = 0.0005;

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

function htmlPage(title, body) {
  return `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:18px -apple-system,sans-serif;margin:24px;line-height:1.5}code{background:#f1f5f9;padding:2px 6px;border-radius:4px}</style>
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
    nextSuggestedRefreshAt: new Date(
      Date.parse(nowIso) + 3_000,
    ).toISOString(),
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
    notes: "Synthetic fixture for simulator map verification.",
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

/* ----------------------------------------------------- marker verification */

function collectHierarchyNodes(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectHierarchyNodes(item, out);
    return out;
  }
  if (!isRecord(node)) return out;
  out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectHierarchyNodes(child, out);
  }
  return out;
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
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

function nodeTextCandidates(node) {
  const attrs = isRecord(node.attributes) ? node.attributes : node;
  return [
    attrs.text,
    attrs.accessibilityText,
    attrs.accessibilityLabel,
    attrs.label,
    attrs.name,
    attrs.title,
    attrs.value,
    node.text,
    node.accessibilityText,
    node.label,
    node.name,
  ].filter((value) => typeof value === "string" && value.trim().length > 0);
}

function readNodeBounds(node) {
  const attrs = isRecord(node.attributes) ? node.attributes : node;
  const candidate = attrs.bounds ?? node.bounds;
  if (typeof candidate === "string") return parseBoundsString(candidate);
  if (
    isRecord(candidate) &&
    typeof candidate.x === "number" &&
    typeof candidate.y === "number" &&
    typeof candidate.width === "number" &&
    typeof candidate.height === "number" &&
    candidate.width > 0 &&
    candidate.height > 0
  ) {
    return {
      left: candidate.x,
      top: candidate.y,
      right: candidate.x + candidate.width,
      bottom: candidate.y + candidate.height,
    };
  }
  return null;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Pure-Node PNG decoder for 8-bit RGB (colorType 2) and RGBA (colorType 6). */
export function decodePng(buffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) {
    throw new Error("invalid PNG buffer");
  }
  if (!buffer.subarray(0, 8).equals(sig)) {
    throw new Error("missing PNG signature");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > buffer.length) throw new Error("truncated PNG chunk");
    const chunk = buffer.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width <= 0 || height <= 0) throw new Error("invalid PNG dimensions");
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(
      `unsupported PNG format: bitDepth=${bitDepth} colorType=${colorType}`,
    );
  }
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const inflated = inflateSync(Buffer.concat(idatChunks));
  if (inflated.length < height * (stride + 1)) {
    throw new Error("inflated PNG data shorter than expected");
  }
  const pixels = Buffer.alloc(width * height * 4);
  const previousRow = Buffer.alloc(stride);
  const currentRow = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = inflated[rowStart];
    for (let i = 0; i < stride; i += 1) {
      const raw = inflated[rowStart + 1 + i];
      const left = i >= channels ? currentRow[i - channels] : 0;
      const up = previousRow[i];
      const upLeft = i >= channels ? previousRow[i - channels] : 0;
      let reconstructed;
      switch (filter) {
        case 0:
          reconstructed = raw;
          break;
        case 1:
          reconstructed = (raw + left) & 0xff;
          break;
        case 2:
          reconstructed = (raw + up) & 0xff;
          break;
        case 3:
          reconstructed = (raw + ((left + up) >> 1)) & 0xff;
          break;
        case 4:
          reconstructed = (raw + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`unsupported PNG filter type ${filter}`);
      }
      currentRow[i] = reconstructed;
    }
    for (let x = 0; x < width; x += 1) {
      const src = x * channels;
      const dst = (y * width + x) * 4;
      pixels[dst] = currentRow[src];
      pixels[dst + 1] = currentRow[src + 1];
      pixels[dst + 2] = currentRow[src + 2];
      pixels[dst + 3] = channels === 4 ? currentRow[src + 3] : 255;
    }
    currentRow.copy(previousRow);
  }
  return { width, height, pixels };
}

function findLargestCluster(mask, width, height, x0, y0) {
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

function scanPinClusters(
  png,
  cropBounds,
  {
    pixelScale = 1,
    minPinPixels = Math.round(100 * pixelScale * pixelScale),
    minPinDimensionPx = Math.round(10 * pixelScale),
    minSeparationPx = Math.round(12 * pixelScale),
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
  let greenCount = 0;
  let redCount = 0;

  for (let y = y0; y < y1; y += 1) {
    const rowOffset = (y - y0) * width;
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * png.width + x) * 4;
      const r = png.pixels[idx];
      const g = png.pixels[idx + 1];
      const b = png.pixels[idx + 2];
      const a = png.pixels[idx + 3];
      if (a < 200) continue;
      // Pickup marker uses driverCanvasTheme.success (#0F7B5A, teal-green); also matches
      // MapKit/GMS rendered pins while excluding pastel park/forest greens (~175,226,140).
      if (r < 115 && g >= 100 && g - r >= 45 && b - r >= 25 && g >= b) {
        greenMask[rowOffset + (x - x0)] = 1;
        greenCount += 1;
        continue;
      }
      // Dropoff marker uses driverCanvasTheme.danger (#B42318); also matches MapKit/GMS red pins.
      if (r >= 140 && r - g >= 50 && r - b >= 50) {
        redMask[rowOffset + (x - x0)] = 1;
        redCount += 1;
      }
    }
  }

  const pickupLargestCluster = findLargestCluster(greenMask, width, height, x0, y0);
  const dropoffLargestCluster = findLargestCluster(redMask, width, height, x0, y0);
  const pickupCentroid = pickupLargestCluster?.centroid ?? null;
  const dropoffCentroid = dropoffLargestCluster?.centroid ?? null;
  const centroidDistancePx =
    pickupCentroid && dropoffCentroid
      ? Math.hypot(
          pickupCentroid.x - dropoffCentroid.x,
          pickupCentroid.y - dropoffCentroid.y,
        )
      : 0;
  const separated = Boolean(
    pickupCentroid && dropoffCentroid && centroidDistancePx >= minSeparationPx,
  );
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
  return {
    cropBounds: { left: x0, top: y0, right: x1, bottom: y1 },
    pixelScale: Number(pixelScale.toFixed(2)),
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

/**
 * Checks whether pickup and dropoff markers are present.
 * 1. Accessibility tree first (requires native MapView node + both markers).
 * 2. Pure-Node PNG contiguous pin cluster analysis strictly inside the
 *    `停靠點地圖` node bounds (never falls back to full-screen scanning).
 * Never passes on MapView element existence alone.
 */
export function analyzeMarkers({
  hierarchy = null,
  screenshotBuffer = null,
  events = [],
  minPinPixels,
  minPinDimensionPx,
  minSeparationPx,
} = {}) {
  const nodes = collectHierarchyNodes(hierarchy);
  const allTexts = nodes.flatMap(nodeTextCandidates);
  const mapNode = nodes.find((node) =>
    nodeTextCandidates(node).some((text) => text.includes(MAP_VIEW_A11Y_LABEL)),
  );
  const mapViewPresent = Boolean(mapNode);

  const flowPickupA11y = events.some(
    (event) => event.caller === "flow" && event.path === "marker_pickup_a11y",
  );
  const flowDropoffA11y = events.some(
    (event) => event.caller === "flow" && event.path === "marker_dropoff_a11y",
  );
  const treePickupA11y = allTexts.some((text) =>
    text.includes(PICKUP_MARKER_TEXT),
  );
  const treeDropoffA11y = allTexts.some((text) =>
    text.includes(DROPOFF_MARKER_TEXT),
  );

  const accessibilityTree = {
    mapViewPresent,
    pickupFound: flowPickupA11y || treePickupA11y,
    dropoffFound: flowDropoffA11y || treeDropoffA11y,
    source: {
      flowPickupA11y,
      flowDropoffA11y,
      treePickupA11y,
      treeDropoffA11y,
    },
  };

  if (
    accessibilityTree.mapViewPresent &&
    accessibilityTree.pickupFound &&
    accessibilityTree.dropoffFound
  ) {
    return {
      method: "accessibility_tree",
      pickupFound: true,
      dropoffFound: true,
      passed: true,
      accessibilityTree,
      screenshotAnalysis: null,
    };
  }

  if (screenshotBuffer) {
    const rootBounds =
      nodes.map(readNodeBounds).find((bounds) => bounds !== null) ?? null;
    const rawMapBounds = mapNode ? readNodeBounds(mapNode) : null;
    if (!hierarchy || !mapNode || !rawMapBounds || !rootBounds) {
      return {
        method: "not_observed",
        pickupFound: accessibilityTree.pickupFound,
        dropoffFound: accessibilityTree.dropoffFound,
        passed: false,
        accessibilityTree,
        screenshotAnalysis: {
          skipped: true,
          reason: !hierarchy
            ? "missing_hierarchy"
            : !mapNode
              ? "missing_map_node"
              : "missing_map_bounds",
        },
      };
    }

    let png;
    try {
      png = decodePng(screenshotBuffer);
    } catch (error) {
      return {
        method: "not_observed",
        pickupFound: accessibilityTree.pickupFound,
        dropoffFound: accessibilityTree.dropoffFound,
        passed: false,
        accessibilityTree,
        screenshotAnalysis: {
          error: error instanceof Error ? error.message : String(error),
        },
      };
    }

    const scaleX = png.width / (rootBounds.right - rootBounds.left);
    const scaleY = png.height / (rootBounds.bottom - rootBounds.top);
    const cropBounds = {
      left: Math.max(0, (rawMapBounds.left - rootBounds.left) * scaleX),
      top: Math.max(0, (rawMapBounds.top - rootBounds.top) * scaleY),
      right: Math.min(png.width, (rawMapBounds.right - rootBounds.left) * scaleX),
      bottom: Math.min(
        png.height,
        (rawMapBounds.bottom - rootBounds.top) * scaleY,
      ),
    };
    if (
      cropBounds.right <= cropBounds.left ||
      cropBounds.bottom <= cropBounds.top
    ) {
      return {
        method: "not_observed",
        pickupFound: accessibilityTree.pickupFound,
        dropoffFound: accessibilityTree.dropoffFound,
        passed: false,
        accessibilityTree,
        screenshotAnalysis: {
          skipped: true,
          reason: "empty_map_bounds",
        },
      };
    }

    const pixelScale = Math.max(1, Math.min(scaleX, scaleY));
    const clusterOptions = { pixelScale };
    if (minPinPixels !== undefined) clusterOptions.minPinPixels = minPinPixels;
    if (minPinDimensionPx !== undefined) {
      clusterOptions.minPinDimensionPx = minPinDimensionPx;
    }
    if (minSeparationPx !== undefined) {
      clusterOptions.minSeparationPx = minSeparationPx;
    }
    const screenshotAnalysis = scanPinClusters(png, cropBounds, clusterOptions);
    if (screenshotAnalysis.passed) {
      return {
        method: "screenshot_pin_analysis",
        pickupFound: true,
        dropoffFound: true,
        passed: true,
        accessibilityTree,
        screenshotAnalysis,
      };
    }
    return {
      method: "not_observed",
      pickupFound:
        accessibilityTree.pickupFound || screenshotAnalysis.pickupFound,
      dropoffFound:
        accessibilityTree.dropoffFound || screenshotAnalysis.dropoffFound,
      passed: false,
      accessibilityTree,
      screenshotAnalysis,
    };
  }

  return {
    method: "not_observed",
    pickupFound: accessibilityTree.pickupFound,
    dropoffFound: accessibilityTree.dropoffFound,
    passed: false,
    accessibilityTree,
    screenshotAnalysis: null,
  };
}

/* ----------------------------------------------------- Apple Maps log probe */

const MAPS_LAUNCH_LINE =
  /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\S+\s+Maps\[\d+:[^\]]+\]\s+\[com\.apple\.Maps:MapsLaunch\]/;
const MAPS_LAUNCH_URL_LINE =
  /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\S+\s+Maps\[\d+:[^\]]+\]\s+\[com\.apple\.Maps:MapsLaunch\].*(?:_openURL:|taskForURL)\s+/;

/** The log has no time zone: it is the local time of the Mac it runs on. */
function logLineTime(line) {
  const at = new Date(line.slice(0, 23).replace(" ", "T"));
  return Number.isNaN(at.getTime()) ? null : at;
}

/** When Apple Maps itself logged that it was opening a URL, in log order. */
export function findAppleMapsLaunches(streamText) {
  return streamText
    .split(/\r?\n/)
    .filter((line) => MAPS_LAUNCH_URL_LINE.test(line))
    .map((line) => logLineTime(line)?.toISOString())
    .filter(Boolean);
}

function parseMapsUrl(candidate) {
  try {
    const parsed = new URL(candidate);
    const daddr =
      parsed.searchParams.get("daddr") || parsed.searchParams.get("ll") || "";
    const pair =
      /^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/.exec(daddr.trim());
    if (pair) {
      return {
        url: candidate,
        latitude: Number(pair[1]),
        longitude: Number(pair[2]),
        dirflg: parsed.searchParams.get("dirflg"),
      };
    }
  } catch {
    // Ignore malformed URL candidate.
  }
  return null;
}

/**
 * Extracts Apple Maps launch destination strictly from `Maps[pid:tid]
 * [com.apple.Maps:MapsLaunch]` `_openURL:` / `taskForURL` lines (or Apple Maps'
 * own sandbox container). Ignores log filter headers, lines emitted by any
 * other process and, when `since` is given, lines logged before that time.
 */
export function parseAppleNavigationProbe({
  streamText = "",
  logText = "",
  hierarchyText = "",
  mapsContainer = "",
  since = null,
} = {}) {
  const allLines = `${streamText}\n${logText}`
    .split(/\r?\n/)
    .filter((line) => !since || logLineTime(line) >= new Date(since));
  const mapsLaunchUrlLines = allLines.filter((line) =>
    MAPS_LAUNCH_URL_LINE.test(line),
  );
  const hasMapsLaunchActivity = allLines.some((line) =>
    MAPS_LAUNCH_LINE.test(line),
  );

  let openedApp = null;
  let url = null;
  let latitude = null;
  let longitude = null;
  let dirflg = null;
  let source = "unknown";

  const urlPattern = /https?:\/\/maps\.apple\.com\/[^\s"'<>\\]+/gi;
  let firstUrl = null;
  for (const line of mapsLaunchUrlLines) {
    urlPattern.lastIndex = 0;
    let match;
    while ((match = urlPattern.exec(line)) !== null) {
      if (!firstUrl) firstUrl = match[0];
      const parsed = parseMapsUrl(match[0]);
      if (parsed) {
        openedApp = "com.apple.Maps";
        url = parsed.url;
        latitude = parsed.latitude;
        longitude = parsed.longitude;
        dirflg = parsed.dirflg;
        source = "url_daddr";
        break;
      }
    }
    if (latitude !== null && longitude !== null) break;
  }
  if (!url && firstUrl) {
    openedApp = "com.apple.Maps";
    url = firstUrl;
  }

  if (latitude === null || longitude === null) {
    const daddrPattern =
      /daddr=([+-]?\d+(?:\.\d+)?)(?:,|%2C)([+-]?\d+(?:\.\d+)?)/i;
    for (const line of mapsLaunchUrlLines) {
      const daddrMatch = daddrPattern.exec(line);
      if (daddrMatch) {
        openedApp = "com.apple.Maps";
        latitude = Number(daddrMatch[1]);
        longitude = Number(daddrMatch[2]);
        source = "url_daddr";
        break;
      }
    }
  }

  if (
    (latitude === null || longitude === null) &&
    mapsContainer &&
    existsSync(mapsContainer)
  ) {
    const stack = [mapsContainer];
    const checked = [];
    while (stack.length > 0 && checked.length < 200) {
      const current = stack.pop();
      let entries = [];
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (checked.length >= 200) break;
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        let buf;
        try {
          buf = readFileSync(full);
        } catch {
          continue;
        }
        if (buf.length > 2 * 1024 * 1024) continue;
        const content = buf.toString("latin1");
        checked.push(full);
        const m = /maps\.apple\.com\/[A-Za-z0-9\-._~:/?#[\]@!$&()*+,;=%]+/i.exec(
          content,
        );
        if (m) {
          const candidateUrl = m[0].startsWith("http")
            ? m[0]
            : `http://${m[0]}`;
          const parsed = parseMapsUrl(candidateUrl);
          if (parsed) {
            openedApp = "com.apple.Maps";
            url = parsed.url;
            latitude = parsed.latitude;
            longitude = parsed.longitude;
            dirflg = parsed.dirflg;
            source = "maps_container_url";
            break;
          }
        }
        const dm = /daddr=([+-]?\d+(?:\.\d+)?)(?:,|%2C)([+-]?\d+(?:\.\d+)?)/i.exec(
          content,
        );
        if (dm) {
          openedApp = "com.apple.Maps";
          latitude = Number(dm[1]);
          longitude = Number(dm[2]);
          source = "maps_container_url";
          break;
        }
      }
      if (latitude !== null && longitude !== null) break;
    }
  }

  if (
    !openedApp &&
    (hasMapsLaunchActivity ||
      /com\.apple\.Maps/i.test(hierarchyText) ||
      /"(?:text|accessibilityText)"\s*:\s*"Maps"/.test(hierarchyText))
  ) {
    openedApp = "com.apple.Maps";
  }

  return { openedApp, url, latitude, longitude, dirflg, source };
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

const isAppleNavTap = (event) =>
  event.caller === "flow" && event.path === "tap_apple_nav";

const isAppleLaunchSignal = (event) =>
  event.caller === "simulator" && event.path === "apple_launch";

const isAppleNavObservation = (event) =>
  event.caller === "simulator" && event.path === "apple_nav";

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

function checkTripMapWithCoordinates(events, options = {}) {
  const read = reader(events);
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

  const variant = options.build?.variant ?? null;
  const markers = options.markers ?? null;

  if (variant === "apple_map") {
    if (
      !markers ||
      markers.passed !== true ||
      (markers.method !== "accessibility_tree" &&
        markers.method !== "screenshot_pin_analysis")
    ) {
      read.problems.push(
        "pickup and dropoff markers were not confirmed via accessibility tree or screenshot pin analysis",
      );
    }
  } else if (variant === "google_map_test_key") {
    if (options.build?.googleMapsKeyMode !== "synthetic_test_key") {
      read.problems.push(
        "google_map_test_key build did not record synthetic_test_key mode",
      );
    }
    if (options.build?.googleMapsPodLinked !== true) {
      read.problems.push(
        "google_map_test_key build did not link react-native-google-maps",
      );
    }
  }

  return finish(read, { order });
}

function checkNavigationGoogleMaps(events) {
  const read = reader(events);
  const tap = read.mark("tap_google_nav");
  const nav = read.need(
    "simulated www.google.com/maps/dir/ request after tapping Google navigation",
    tap,
    isGoogleNavRequest,
  );
  if (nav) {
    if (nav.query?.api !== "1") {
      read.problems.push(
        `Google navigation api param was "${nav.query?.api ?? ""}", expected "1"`,
      );
    }
    if (nav.query?.travelmode !== "driving") {
      read.problems.push(
        `Google navigation travelmode was "${nav.query?.travelmode ?? ""}", expected "driving"`,
      );
    }
    if (nav.query?.destination !== EXPECTED_GOOGLE_PICKUP_DESTINATION) {
      read.problems.push(
        `Google navigation destination was "${nav.query?.destination ?? ""}", expected "${EXPECTED_GOOGLE_PICKUP_DESTINATION}"`,
      );
    }
  }
  return finish(read, { tap, nav });
}

function checkNavigationAppleMaps(events) {
  const read = reader(events);
  const tap = read.mark("tap_apple_nav");
  // Only that Apple Maps started; the destination is judged on `observation`.
  const launch = read.need(
    "Apple Maps start signal after tapping Apple navigation",
    tap,
    isAppleLaunchSignal,
  );
  const observation = read.need(
    "Apple Maps launch observation after tapping Apple navigation",
    tap,
    isAppleNavObservation,
  );
  if (observation) {
    const note = observation.note ?? {};
    const openedMaps = note.openedApp === "com.apple.Maps";
    if (!openedMaps) {
      read.problems.push(
        `Apple navigation did not open Apple Maps (openedApp=${note.openedApp ?? "none"})`,
      );
    }
    const lat = note.latitude;
    const lng = note.longitude;
    if (typeof lat !== "number" || typeof lng !== "number") {
      read.problems.push(
        "Apple navigation destination coordinates were not captured from Maps launch",
      );
    } else if (note.source === "url_daddr") {
      if (
        lat !== EXPECTED_APPLE_DROPOFF_COORDINATE.latitude ||
        lng !== EXPECTED_APPLE_DROPOFF_COORDINATE.longitude
      ) {
        read.problems.push(
          `Apple navigation URL destination was ${lat},${lng}, expected ${EXPECTED_APPLE_DROPOFF_COORDINATE.latitude},${EXPECTED_APPLE_DROPOFF_COORDINATE.longitude}`,
        );
      }
    } else if (
      Math.abs(lat - EXPECTED_APPLE_DROPOFF_COORDINATE.latitude) >
        APPLE_COORD_TOLERANCE_DEG ||
      Math.abs(lng - EXPECTED_APPLE_DROPOFF_COORDINATE.longitude) >
        APPLE_COORD_TOLERANCE_DEG
    ) {
      read.problems.push(
        `Apple navigation destination ${lat},${lng} did not match dropoff ${EXPECTED_APPLE_DROPOFF_COORDINATE.latitude},${EXPECTED_APPLE_DROPOFF_COORDINATE.longitude}`,
      );
    }
  }
  return finish(read, { tap, launch, observation });
}

function checkTripMissingCoordinatesAndAction(events) {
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
  const tap = read.mark("tap_trip_action");
  const allDeparts = events.filter(isDepartPost(FIXTURES.missingCoords.taskId));
  if (allDeparts.length === 0) {
    read.problems.push(
      "missing: POST /api/driver/tasks/sim-task-missing-coords/depart",
    );
  } else if (allDeparts.length > 1) {
    read.problems.push(
      `expected depart action exactly once, received ${allDeparts.length} requests`,
    );
  }
  const depart = read.need(
    "depart action (HTTP 200) after tapping trip action button",
    tap,
    (event) =>
      isDepartPost(FIXTURES.missingCoords.taskId)(event) &&
      event.status === 200 &&
      event.note?.authenticated === true,
  );
  const refreshedTasks = read.need(
    "authenticated task list read reflecting enroute_pickup after depart",
    depart,
    (event) =>
      isAuthenticatedAppGet("/api/driver/tasks")(event) &&
      event.note?.activeStatus === "enroute_pickup",
  );
  const strayNav = events.filter(
    (event) =>
      (event.host === HOSTS.googleNav && event.path === "/maps/dir/") ||
      isAppleNavObservation(event),
  );
  if (strayNav.length > 0) {
    read.problems.push(
      "navigation was triggered during missing-coordinates scenario",
    );
  }
  return finish(read, { order, tap, depart, refreshedTasks });
}

export const SCENARIOS = Object.freeze({
  driver_register_and_open_trip: {
    acceptance: "司機透過正式裝置註冊與認證 API 登入並開啟行程頁",
    check: checkDriverRegisterAndOpenTrip,
  },
  trip_map_with_coordinates: {
    acceptance:
      "有座標時依建置選用對應原生圖層（無金鑰 Apple 地圖含上下車標記／測試金鑰選用 Google 地圖元件）",
    check: checkTripMapWithCoordinates,
  },
  navigation_google_maps: {
    acceptance: "Google 導航按鈕開啟的目的地與上車點座標一致",
    check: checkNavigationGoogleMaps,
  },
  navigation_apple_maps: {
    acceptance: "Apple 導航按鈕開啟的目的地與下車點座標一致",
    check: checkNavigationAppleMaps,
  },
  trip_missing_coordinates_and_action: {
    acceptance: "缺座標時不顯示導航按鈕並保留地址；行程動作送出且本機服務只收到一次",
    check: checkTripMissingCoordinatesAndAction,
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

/** How long Apple Maps took to start. Reported only: no verdict uses it. */
function measureAppleMapsLaunch(events) {
  const own = events.filter(
    (event) => event.scenario === "navigation_apple_maps",
  );
  const tap = own.find(isAppleNavTap);
  const launch = own.find(isAppleLaunchSignal);
  if (!tap || !launch) return null;
  const { launchedAt } = launch.note;
  return {
    tapAt: tap.at,
    launchedAt,
    signalledAt: launch.at,
    secondsAfterTap: (Date.parse(launchedAt) - Date.parse(tap.at)) / 1000,
  };
}

export function buildReceipt({ build, ui = {}, events = [], markers = null }) {
  const variant = build?.variant ?? "unknown";
  const variantValid = BUILD_VARIANTS.includes(variant);
  const scenarios = Object.keys(SCENARIOS).map((name) => {
    const server = checkScenario(name, events, { build, markers });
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
  return {
    schemaVersion: 1,
    task: TASK_ID,
    parentTask: PARENT_TASK_ID,
    baselineOriginDevSha: BASELINE_ORIGIN_DEV_SHA,
    environment: "ios_simulator",
    ...build,
    signing: {
      signed: false,
      appleCertificate: false,
      easBuild: false,
      note: "Ad-hoc simulator signature only; no Apple certificate, EAS, or release signing.",
    },
    simulated: [
      "driver API (device registration, tasks, task views, order, depart, heartbeats)",
      "www.google.com/maps/dir/ navigation destination",
    ],
    markers: markers ?? {
      method: "not_observed",
      pickupFound: false,
      dropoffFound: false,
      passed: false,
    },
    appleMapsLaunch: measureAppleMapsLaunch(events),
    notVerified: { ...NOT_VERIFIED },
    scenarios,
    passed: variantValid && scenarios.every((scenario) => scenario.passed),
  };
}

/* ----------------------------------------------------------------- service */

export function createLocalService({
  now = () => new Date(),
  // Below the 5 minutes after which Maestro 2.13.0 gives up on a request.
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
    return scenario === "trip_missing_coordinates_and_action"
      ? FIXTURES.missingCoords
      : FIXTURES.withCoords;
  }

  function record(caller, request, url, host) {
    const query = {};
    // Only record non-secret navigation params; never log tokens, codes, or phones.
    for (const name of ["api", "destination", "travelmode", "driverId", "orderId"]) {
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
    refreshTokens.set(refreshToken, { driverId: SIM_DRIVER.driverId, deviceId });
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
        return fail(401, "DRIVER_DEVICE_REFRESH_INVALID", "Invalid refresh token");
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
            description: "Disabled for simulator map check",
            updatedAt: nowIso,
          },
          {
            key: "driver-app.tasks",
            enabled: true,
            description: "Enabled for simulator map check",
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
        return fail(403, "FORBIDDEN", "Cannot access another driver's settings");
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
      if (url.pathname === "/_driver-sim-probe") {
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
    const event = record("refused", request, url, host);
    return send(response, event, 421, html, "host not permitted");
  }

  const waits = {
    apple_launch: (own) => own.some(isAppleLaunchSignal),
    google_nav: (own) => own.some(isGoogleNavRequest),
    registered: (own) => own.some(isRegisterSuccess),
    trip_loaded: (own) =>
      own.some(
        isAuthenticatedAppGet(
          `/api/driver/tasks/${activeFixture().taskId}/order`,
        ),
      ),
  };

  /** What the simulator may report. A null note is refused and not recorded. */
  const observe = {
    apple_nav: (body) => ({
      openedApp: typeof body.openedApp === "string" ? body.openedApp : null,
      url: typeof body.url === "string" ? body.url : null,
      latitude:
        typeof body.latitude === "number" && Number.isFinite(body.latitude)
          ? body.latitude
          : null,
      longitude:
        typeof body.longitude === "number" && Number.isFinite(body.longitude)
          ? body.longitude
          : null,
      dirflg: typeof body.dirflg === "string" ? body.dirflg : null,
      source: typeof body.source === "string" ? body.source : "unknown",
    }),
    // Counts only from the tap on, so an earlier Apple Maps start proves nothing.
    apple_launch: (body) => {
      const tap = events.find(
        (event) => event.scenario === scenario && isAppleNavTap(event),
      );
      const launchedAt = Date.parse(body.launchedAt);
      if (!tap || !(launchedAt >= Date.parse(tap.at))) return null;
      return { launchedAt: new Date(launchedAt).toISOString() };
    },
  };

  function handleControl(request, response) {
    const reply = (status, body) =>
      send(response, null, status, json, JSON.stringify(body));
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const [, action, name] = url.pathname.split("/");

    if (request.method === "POST" && action === "observe" && observe[name]) {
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
        const note = observe[name](body);
        if (note) {
          const event = record(
            "simulator",
            request,
            { pathname: name, searchParams: new URLSearchParams() },
            "control",
          );
          event.status = 200;
          event.note = note;
        }
        reply(200, { observed: note !== null });
      });
      return;
    }

    request.resume();
    if (action === "health") return reply(200, { ok: true });
    if (action === "events") return reply(200, events);
    if (action === "scenario") {
      scenario = name;
      if (name === "trip_missing_coordinates_and_action") {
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
    cert: readFileSync(env.DRIVER_IOS_TLS_CERT),
    key: readFileSync(env.DRIVER_IOS_TLS_KEY),
  };
  await listen(
    https.createServer(tls, service.handlePublic),
    Number(env.DRIVER_IOS_TLS_PORT ?? 443),
    "::",
  );
  await listen(
    http.createServer(service.handleControl),
    Number(env.DRIVER_IOS_CONTROL_PORT),
    "127.0.0.1",
  );
  console.log("driver local service is ready");
}

function readJsonIfExists(filePath) {
  if (!filePath || filePath === "-") return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readBufferIfExists(filePath) {
  if (!filePath || filePath === "-") return null;
  try {
    return readFileSync(filePath);
  } catch {
    return null;
  }
}

function inspectMarkersCli([hierarchyFile, screenshotFile, eventsFile, outFile]) {
  const hierarchy = readJsonIfExists(hierarchyFile);
  const screenshotBuffer = readBufferIfExists(screenshotFile);
  const events = readJsonIfExists(eventsFile) ?? [];
  const result = analyzeMarkers({ hierarchy, screenshotBuffer, events });
  writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `markers: method=${result.method} pickup=${result.pickupFound} dropoff=${result.dropoffFound} passed=${result.passed}`,
  );
}

function writeReceiptCli([buildFile, uiFile, eventsFile, markersFile, receiptFile]) {
  const ui = Object.fromEntries(
    readFileSync(uiFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t")),
  );
  const receipt = buildReceipt({
    build: JSON.parse(readFileSync(buildFile, "utf8")),
    ui,
    events: JSON.parse(readFileSync(eventsFile, "utf8")),
    markers: readJsonIfExists(markersFile),
  });
  writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
  for (const item of receipt.scenarios) {
    console.log(
      `${item.passed ? "PASS" : "FAIL"} ${item.scenario} (screen ${item.screen}, requests ${item.server})` +
        item.problems.map((problem) => `\n     ${problem}`).join(""),
    );
  }
  if (!receipt.passed) process.exitCode = 1;
}

/**
 * Follows the simulator log while the flow waits, and tells the service once
 * Apple Maps has opened a URL after the tap. Runs until then or until stopped.
 */
async function watchAppleLaunchCli([streamFile, control]) {
  let reported = 0;
  for (;;) {
    const launches = existsSync(streamFile)
      ? findAppleMapsLaunches(readFileSync(streamFile, "utf8"))
      : [];
    for (const launchedAt of launches.slice(reported)) {
      const response = await fetch(`${control}/observe/apple_launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ launchedAt }),
      });
      const { observed } = await response.json();
      console.log(`apple-launch: ${launchedAt} observed=${observed}`);
      if (observed) return;
      reported += 1;
    }
    await sleep(250);
  }
}

async function probeAppleNavCli([
  streamFile,
  logFile,
  hierarchyFile,
  mapsContainer,
  outFile,
  control,
]) {
  const events = await (await fetch(`${control}/events`)).json();
  const tap = events.find(
    (event) =>
      event.scenario === "navigation_apple_maps" && isAppleNavTap(event),
  );
  const readText = (p) =>
    p && p !== "-" && existsSync(p) ? readFileSync(p, "utf8") : "";
  const payload = parseAppleNavigationProbe({
    streamText: readText(streamFile),
    logText: readText(logFile),
    hierarchyText: readText(hierarchyFile),
    mapsContainer: mapsContainer && mapsContainer !== "-" ? mapsContainer : "",
    since: tap?.at,
  });
  writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(
    `apple-nav: openedApp=${payload.openedApp ?? "none"} source=${payload.source} lat=${payload.latitude ?? "null"} lng=${payload.longitude ?? "null"}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "serve") await serve(process.env);
  else if (command === "inspect-markers") inspectMarkersCli(rest);
  else if (command === "watch-apple-launch") await watchAppleLaunchCli(rest);
  else if (command === "probe-apple-nav") await probeAppleNavCli(rest);
  else if (command === "receipt") writeReceiptCli(rest);
  else if (command === "hosts-api") console.log(API_HOSTS.join("\n"));
  else if (command === "hosts-nav") console.log(POST_BUILD_HOSTS.join("\n"));
  else if (command === "hosts-cert")
    console.log(
      [...API_HOSTS, ...POST_BUILD_HOSTS, ...REFUSED_HOSTS].join("\n"),
    );
  else if (command === "scenarios") console.log(Object.keys(SCENARIOS).join("\n"));
  else {
    console.error(
      "usage: local-service.mjs serve|inspect-markers|watch-apple-launch|probe-apple-nav|receipt|hosts-api|hosts-nav|hosts-cert|scenarios",
    );
    process.exitCode = 2;
  }
}
