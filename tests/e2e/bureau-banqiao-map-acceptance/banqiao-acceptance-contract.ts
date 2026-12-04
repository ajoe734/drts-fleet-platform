import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import {
  OPS_MAP_MAX_ZOOM,
  OPS_MAP_MIN_ZOOM,
  OPS_MAP_MOCK_TILE_URL_TEMPLATE,
  buildOpsMapTileViewport,
  normalizeOpsMapBounds,
  type OpsMapPoint,
} from "../../../apps/ops-console-web/app/dispatch/ops-map-board";

export const TASK_ID = "BUREAU-BANQIAO-HOSTED-MOCK-TILE-ACCEPTANCE-20261203";
export const PARENT_TASK_ID = "BUREAU-OPS-MAP-BANQIAO-TILES-20261123";
export const PARENT_PRODUCT_PR = 3397;
export const PARENT_CANDIDATE_SHA = "aa396bdd794027fffd3ad1abf9170832a98b3e02";
export const PARENT_MERGE_SHA = "aa33794689146a5c8def95485250dd5c5df73869";
export const EXPECTED_MOCK_TILE_TREE_SHA =
  "c5f862797e6e322174e6661ff419459c1f2fce19";
export const EXPECTED_PACKAGED_TILE_COUNT = 1212;
export const EXPECTED_MOCK_TILE_URL_TEMPLATE = OPS_MAP_MOCK_TILE_URL_TEMPLATE;
export const EXPECTED_ROOT_MOCK_TILE_PATH = "/mock-map-tiles/0/0/0.svg";
export const EXPECTED_DISPATCH_VIEWPORT = { width: 720, height: 360 } as const;
export const EXPECTED_CALLCENTER_VIEWPORT = {
  width: 640,
  height: 280,
} as const;

export const EXPECTED_HISTORICAL_MISSING_COUNTS_BY_ZOOM: Readonly<
  Record<number, number>
> = {
  15: 2,
  16: 6,
  17: 6,
  18: 8,
};
export const EXPECTED_HISTORICAL_MISSING_TOTAL = 22;

export interface HistoricalMissingTile {
  zoom: number;
  x: number;
  y: number;
  path: string;
}

export const EXPECTED_HISTORICAL_MISSING_TILES: readonly HistoricalMissingTile[] =
  [
    {
      zoom: 15,
      x: 27441,
      y: 14030,
      path: "/mock-map-tiles/15/27441/14030.svg",
    },
    {
      zoom: 15,
      x: 27441,
      y: 14031,
      path: "/mock-map-tiles/15/27441/14031.svg",
    },
    {
      zoom: 16,
      x: 54878,
      y: 28061,
      path: "/mock-map-tiles/16/54878/28061.svg",
    },
    {
      zoom: 16,
      x: 54879,
      y: 28061,
      path: "/mock-map-tiles/16/54879/28061.svg",
    },
    {
      zoom: 16,
      x: 54880,
      y: 28061,
      path: "/mock-map-tiles/16/54880/28061.svg",
    },
    {
      zoom: 16,
      x: 54881,
      y: 28061,
      path: "/mock-map-tiles/16/54881/28061.svg",
    },
    {
      zoom: 16,
      x: 54881,
      y: 28062,
      path: "/mock-map-tiles/16/54881/28062.svg",
    },
    {
      zoom: 16,
      x: 54881,
      y: 28063,
      path: "/mock-map-tiles/16/54881/28063.svg",
    },
    {
      zoom: 17,
      x: 109758,
      y: 56124,
      path: "/mock-map-tiles/17/109758/56124.svg",
    },
    {
      zoom: 17,
      x: 109759,
      y: 56124,
      path: "/mock-map-tiles/17/109759/56124.svg",
    },
    {
      zoom: 17,
      x: 109760,
      y: 56124,
      path: "/mock-map-tiles/17/109760/56124.svg",
    },
    {
      zoom: 17,
      x: 109761,
      y: 56124,
      path: "/mock-map-tiles/17/109761/56124.svg",
    },
    {
      zoom: 17,
      x: 109760,
      y: 56125,
      path: "/mock-map-tiles/17/109760/56125.svg",
    },
    {
      zoom: 17,
      x: 109761,
      y: 56125,
      path: "/mock-map-tiles/17/109761/56125.svg",
    },
    {
      zoom: 18,
      x: 219518,
      y: 112249,
      path: "/mock-map-tiles/18/219518/112249.svg",
    },
    {
      zoom: 18,
      x: 219519,
      y: 112249,
      path: "/mock-map-tiles/18/219519/112249.svg",
    },
    {
      zoom: 18,
      x: 219520,
      y: 112249,
      path: "/mock-map-tiles/18/219520/112249.svg",
    },
    {
      zoom: 18,
      x: 219521,
      y: 112249,
      path: "/mock-map-tiles/18/219521/112249.svg",
    },
    {
      zoom: 18,
      x: 219518,
      y: 112250,
      path: "/mock-map-tiles/18/219518/112250.svg",
    },
    {
      zoom: 18,
      x: 219519,
      y: 112250,
      path: "/mock-map-tiles/18/219519/112250.svg",
    },
    {
      zoom: 18,
      x: 219520,
      y: 112250,
      path: "/mock-map-tiles/18/219520/112250.svg",
    },
    {
      zoom: 18,
      x: 219521,
      y: 112250,
      path: "/mock-map-tiles/18/219521/112250.svg",
    },
  ];

export const EXPECTED_HISTORICAL_MISSING_TILE_PATHS: readonly string[] =
  EXPECTED_HISTORICAL_MISSING_TILES.map((tile) => tile.path);

export const BANQIAO_CASE = {
  pickup: {
    id: "bureau-banqiao",
    label: "合成板橋車站",
    address: "新北市板橋區合成板橋車站",
    lat: 25.0142,
    lng: 121.4636,
  },
  dropoff: {
    id: "bureau-city-hall",
    label: "合成新北市政府",
    address: "新北市板橋區合成市政府",
    lat: 25.012,
    lng: 121.4654,
  },
  center: {
    lat: 25.0131,
    lng: 121.4645,
  },
  driver: {
    driverId: "drv-demo-001",
    lat: 25.0135,
    lng: 121.4642,
    accuracyM: 5,
  },
  passenger: {
    passengerId: "pax-banqiao-mock-tile-acceptance",
    name: "合成板橋圖磚驗收乘客",
    phone: "0900000018",
  },
} as const;

export const PRODUCT_MAP_TRACKED_FILES = [
  "apps/ops-console-web/next.config.ts",
  "apps/ops-console-web/Dockerfile",
  "apps/ops-console-web/app/dispatch/ops-map-board.ts",
  "apps/ops-console-web/app/dispatch/page.tsx",
  "apps/ops-console-web/app/callcenter/page.tsx",
  "apps/ops-console-web/app/callcenter/callcenter-interactive-map.tsx",
  "apps/ops-console-web/app/api/map-provider-config/route.ts",
  "apps/ops-console-web/components/google-map-base-layer.tsx",
  "apps/ops-console-web/public/mock-map-tiles/0/0/0.svg",
  "tests/e2e/pax-bureau-acceptance/external-map-port.cjs",
] as const;

export interface BanqiaoTileInventory {
  packagedCount: number;
  rootTileSha256: string;
  missingTiles: HistoricalMissingTile[];
  missingCountsByZoom: Record<number, number>;
}

export function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function collectPackagedMockTilePaths(
  mockTilesDir: string,
  prefix = "/mock-map-tiles",
): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(mockTilesDir, { withFileTypes: true })) {
    const fullPath = resolve(mockTilesDir, entry.name);
    const relPath = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...collectPackagedMockTilePaths(fullPath, relPath));
    } else if (entry.isFile() && entry.name.endsWith(".svg")) {
      results.push(relPath);
    }
  }
  return results.sort();
}

export function computeBanqiaoHistoricalMissingTiles(
  packagedTilePaths: ReadonlySet<string>,
): {
  missingTiles: HistoricalMissingTile[];
  missingCountsByZoom: Record<number, number>;
} {
  const points: OpsMapPoint[] = [
    {
      key: `${BANQIAO_CASE.pickup.id}:pickup`,
      kind: "pickup",
      label: BANQIAO_CASE.pickup.label,
      lat: BANQIAO_CASE.pickup.lat,
      lng: BANQIAO_CASE.pickup.lng,
    },
    {
      key: `${BANQIAO_CASE.dropoff.id}:dropoff`,
      kind: "dropoff",
      label: BANQIAO_CASE.dropoff.label,
      lat: BANQIAO_CASE.dropoff.lat,
      lng: BANQIAO_CASE.dropoff.lng,
    },
  ];
  const bounds = normalizeOpsMapBounds(points);
  if (!bounds) {
    throw new Error("Banqiao bounds could not be computed.");
  }

  const missingTiles: HistoricalMissingTile[] = [];
  const missingCountsByZoom: Record<number, number> = {};

  for (let zoom = OPS_MAP_MIN_ZOOM; zoom <= OPS_MAP_MAX_ZOOM; zoom += 1) {
    const viewport = buildOpsMapTileViewport({
      bounds,
      zoom,
      width: EXPECTED_DISPATCH_VIEWPORT.width,
      height: EXPECTED_DISPATCH_VIEWPORT.height,
      tileUrlTemplate: EXPECTED_MOCK_TILE_URL_TEMPLATE,
    });
    const missingAtZoom = viewport.tiles.filter(
      (tile) => !packagedTilePaths.has(tile.src),
    );
    if (missingAtZoom.length > 0) {
      missingCountsByZoom[zoom] = missingAtZoom.length;
    }
    for (const tile of missingAtZoom) {
      missingTiles.push({
        zoom: tile.z,
        x: tile.x,
        y: tile.y,
        path: tile.src,
      });
    }
  }

  return { missingTiles, missingCountsByZoom };
}

export function loadBanqiaoTileInventory(
  repoRoot: string,
): BanqiaoTileInventory {
  const mockTilesDir = resolve(
    repoRoot,
    "apps/ops-console-web/public/mock-map-tiles",
  );
  const rootTilePath = resolve(mockTilesDir, "0/0/0.svg");
  if (!existsSync(rootTilePath)) {
    throw new Error(`Root mock tile not found: ${rootTilePath}`);
  }
  const packagedList = collectPackagedMockTilePaths(mockTilesDir);
  const packagedSet = new Set(packagedList);
  const { missingTiles, missingCountsByZoom } =
    computeBanqiaoHistoricalMissingTiles(packagedSet);
  const rootTileSha256 = sha256Hex(readFileSync(rootTilePath));

  return {
    packagedCount: packagedSet.size,
    rootTileSha256,
    missingTiles,
    missingCountsByZoom,
  };
}

export function collectTrackedProductFileHashes(
  repoRoot: string,
): Record<string, { bytes: number; sha256: string }> {
  const out: Record<string, { bytes: number; sha256: string }> = {};
  for (const relPath of PRODUCT_MAP_TRACKED_FILES) {
    const absPath = resolve(repoRoot, relPath);
    const buf = readFileSync(absPath);
    out[relPath] = {
      bytes: buf.byteLength,
      sha256: sha256Hex(buf),
    };
  }
  return out;
}

export function isValidSchematicMapTileSvg(
  contentType: string | null | undefined,
  body: string,
): boolean {
  const normalizedType = (contentType ?? "").toLowerCase();
  return (
    normalizedType.includes("image/svg+xml") &&
    body.includes("<svg") &&
    body.includes('viewBox="0 0 256 256"')
  );
}

const SENSITIVE_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  {
    name: "jwt_or_oidc_token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    name: "bearer_header_value",
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  },
  {
    name: "google_api_key",
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/,
  },
  {
    name: "pem_private_key",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  {
    name: "secret_token_assignment",
    regex:
      /"(?:authorization|cookie|set-cookie|id_token|access_token|refresh_token|browserKey|jwtSecret|signingSecret)"\s*:\s*"[^"]{8,}"/i,
  },
];

export function findSensitiveDataViolations(payload: unknown): string[] {
  const serialized =
    typeof payload === "string" ? payload : JSON.stringify(payload);
  const violations: string[] = [];
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.regex.test(serialized)) {
      violations.push(pattern.name);
    }
  }
  return violations;
}

export function assertNoSensitiveData(payload: unknown): void {
  const violations = findSensitiveDataViolations(payload);
  if (violations.length > 0) {
    throw new Error(
      `Refusing to write unsafe receipt containing sensitive pattern(s): ${violations.join(", ")}`,
    );
  }
}

export function sanitizeReceiptErrorMessage(
  raw: unknown,
  maxLength = 240,
): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? "");
  const redacted = text
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      "[REDACTED_JWT]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]")
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(
      /([?&](?:token|id_token|access_token|refresh_token|key|api_key|sig)=)[^&\s"']+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /("(?:authorization|cookie|set-cookie|id_token|access_token|refresh_token|browserKey|jwtSecret|signingSecret)"\s*:\s*")[^"]+(")/gi,
      "$1[REDACTED]$2",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (!redacted) {
    return "unknown_error";
  }
  return redacted.length > maxLength
    ? `${redacted.slice(0, maxLength - 3)}...`
    : redacted;
}

export function isValidCommitSha(value: string | undefined | null): boolean {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

export interface CloudRunTrafficEntry {
  revisionName: string | null;
  percent: number;
  latestRevision: boolean;
  tag: string | null;
}

export interface CloudRunServiceTrafficInfo {
  serviceUrl: string | null;
  serviceUrlValid: boolean;
  latestReadyRevisionName: string | null;
  latestCreatedRevisionName: string | null;
  trafficEntries: CloudRunTrafficEntry[];
  servingRevision: string | null;
  servingTrafficPercent: number | null;
  single100PercentTraffic: boolean;
  servingMatchesLatestReady: boolean;
}

export interface CloudRunRevisionMetadata {
  imageUri: string | null;
  revisionCandidateSha: string | null;
  runtimeMapProviderMode: string | null;
  runtimeMapProviderTileTemplate: string | null;
  runtimeNextPublicMapTileUrlTemplate: string | null;
}

export interface CloudRunRevisionSnapshot
  extends CloudRunServiceTrafficInfo, CloudRunRevisionMetadata {
  phase: "before" | "after";
  capturedAt: string;
  ok: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  gcpProjectId: string | null;
  gcpRegion: string | null;
  serviceName: string | null;
}

export interface CloudRunConsistencyResult {
  consistent: boolean;
  mismatches: string[];
}

function safeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.replace(/\r?\n/g, " ").trim();
  return normalized.length > 0 ? normalized : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseCloudRunServiceTraffic(
  serviceJson: unknown,
  expectedServiceName: string,
): CloudRunServiceTrafficInfo {
  const root =
    serviceJson && typeof serviceJson === "object"
      ? (serviceJson as Record<string, unknown>)
      : {};
  const status =
    root.status && typeof root.status === "object"
      ? (root.status as Record<string, unknown>)
      : {};

  const serviceUrl = safeNonEmptyString(status.url)?.replace(/\/$/, "") ?? null;
  const urlPattern = new RegExp(
    `^https://${escapeRegExp(expectedServiceName)}-[a-z0-9-]+\\.a\\.run\\.app$`,
  );
  const serviceUrlValid = Boolean(serviceUrl && urlPattern.test(serviceUrl));

  const latestReadyRevisionName = safeNonEmptyString(
    status.latestReadyRevisionName,
  );
  const latestCreatedRevisionName = safeNonEmptyString(
    status.latestCreatedRevisionName,
  );

  const rawTraffic = Array.isArray(status.traffic) ? status.traffic : [];
  const trafficEntries: CloudRunTrafficEntry[] = rawTraffic
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === "object"),
    )
    .map((entry) => ({
      revisionName: safeNonEmptyString(entry.revisionName),
      percent:
        typeof entry.percent === "number" && Number.isFinite(entry.percent)
          ? entry.percent
          : 0,
      latestRevision: entry.latestRevision === true,
      tag: safeNonEmptyString(entry.tag),
    }));

  const activeTargets = trafficEntries.filter((entry) => entry.percent > 0);
  const totalPercent = activeTargets.reduce(
    (sum, entry) => sum + entry.percent,
    0,
  );
  const singleTarget =
    activeTargets.length === 1 &&
    totalPercent === 100 &&
    activeTargets[0]!.percent === 100 &&
    Boolean(activeTargets[0]!.revisionName)
      ? activeTargets[0]!
      : null;

  const servingRevision = singleTarget?.revisionName ?? null;
  const servingTrafficPercent = singleTarget?.percent ?? null;
  const single100PercentTraffic = singleTarget !== null;
  const servingMatchesLatestReady = Boolean(
    servingRevision &&
    latestReadyRevisionName &&
    servingRevision === latestReadyRevisionName,
  );

  return {
    serviceUrl,
    serviceUrlValid,
    latestReadyRevisionName,
    latestCreatedRevisionName,
    trafficEntries,
    servingRevision,
    servingTrafficPercent,
    single100PercentTraffic,
    servingMatchesLatestReady,
  };
}

export function parseCloudRunRevisionMetadata(
  revisionJson: unknown,
): CloudRunRevisionMetadata {
  const root =
    revisionJson && typeof revisionJson === "object"
      ? (revisionJson as Record<string, unknown>)
      : {};
  const spec =
    root.spec && typeof root.spec === "object"
      ? (root.spec as Record<string, unknown>)
      : {};
  const containers = Array.isArray(spec.containers) ? spec.containers : [];
  const firstContainer =
    containers[0] && typeof containers[0] === "object"
      ? (containers[0] as Record<string, unknown>)
      : {};

  const rawEnv = Array.isArray(firstContainer.env) ? firstContainer.env : [];
  const envMap = new Map<string, string>();
  for (const item of rawEnv) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as Record<string, unknown>;
    const name = safeNonEmptyString(record.name);
    // Only extract plain literal values; never touch secretKeyRef / valueFrom.
    if (name && typeof record.value === "string") {
      const value = safeNonEmptyString(record.value);
      if (value !== null) {
        envMap.set(name, value);
      }
    }
  }

  return {
    imageUri: safeNonEmptyString(firstContainer.image),
    revisionCandidateSha: envMap.get("DRTS_CANDIDATE_SHA") ?? null,
    runtimeMapProviderMode: envMap.get("MAP_PROVIDER_MODE") ?? null,
    runtimeMapProviderTileTemplate:
      envMap.get("MAP_PROVIDER_TILE_URL_TEMPLATE") ?? null,
    runtimeNextPublicMapTileUrlTemplate:
      envMap.get("NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE") ?? null,
  };
}

export function buildCloudRunRevisionSnapshot(params: {
  phase: "before" | "after";
  capturedAt?: string;
  gcpProjectId: string | null;
  gcpRegion: string | null;
  expectedServiceName: string;
  serviceJson: unknown;
  revisionJson: unknown | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}): CloudRunRevisionSnapshot {
  const trafficInfo = parseCloudRunServiceTraffic(
    params.serviceJson,
    params.expectedServiceName,
  );
  const revisionMeta = params.revisionJson
    ? parseCloudRunRevisionMetadata(params.revisionJson)
    : {
        imageUri: null,
        revisionCandidateSha: null,
        runtimeMapProviderMode: null,
        runtimeMapProviderTileTemplate: null,
        runtimeNextPublicMapTileUrlTemplate: null,
      };

  const errorCode =
    params.errorCode ??
    (!trafficInfo.serviceUrlValid
      ? "invalid_service_url"
      : !trafficInfo.single100PercentTraffic
        ? "traffic_not_single_100_percent_revision"
        : !params.revisionJson
          ? "serving_revision_describe_missing"
          : null);
  const ok = errorCode === null;

  return {
    phase: params.phase,
    capturedAt: params.capturedAt ?? new Date().toISOString(),
    ok,
    errorCode,
    errorMessage: params.errorMessage
      ? sanitizeReceiptErrorMessage(params.errorMessage)
      : null,
    gcpProjectId: params.gcpProjectId,
    gcpRegion: params.gcpRegion,
    serviceName: params.expectedServiceName,
    ...trafficInfo,
    ...revisionMeta,
  };
}

export function compareCloudRunBeforeAfter(
  before: CloudRunRevisionSnapshot | null | undefined,
  after: CloudRunRevisionSnapshot | null | undefined,
): CloudRunConsistencyResult {
  const mismatches: string[] = [];
  if (!before) {
    mismatches.push("before_snapshot_missing");
  } else {
    if (!before.ok) {
      mismatches.push(
        `before_snapshot_not_ok:${before.errorCode ?? "unknown"}`,
      );
    }
    if (!before.single100PercentTraffic) {
      mismatches.push("before_traffic_not_single_100_percent");
    }
  }
  if (!after) {
    mismatches.push("after_snapshot_missing");
  } else {
    if (!after.ok) {
      mismatches.push(`after_snapshot_not_ok:${after.errorCode ?? "unknown"}`);
    }
    if (!after.single100PercentTraffic) {
      mismatches.push("after_traffic_not_single_100_percent");
    }
  }

  if (before && after && before.ok && after.ok) {
    const fields: ReadonlyArray<{
      key: keyof Pick<
        CloudRunRevisionSnapshot,
        | "serviceUrl"
        | "servingRevision"
        | "servingTrafficPercent"
        | "imageUri"
        | "revisionCandidateSha"
        | "runtimeMapProviderMode"
        | "runtimeMapProviderTileTemplate"
        | "runtimeNextPublicMapTileUrlTemplate"
      >;
      label: string;
    }> = [
      { key: "serviceUrl", label: "service_url_changed" },
      { key: "servingRevision", label: "serving_revision_changed" },
      {
        key: "servingTrafficPercent",
        label: "serving_traffic_percent_changed",
      },
      { key: "imageUri", label: "image_uri_changed" },
      { key: "revisionCandidateSha", label: "revision_candidate_sha_changed" },
      {
        key: "runtimeMapProviderMode",
        label: "runtime_map_provider_mode_changed",
      },
      {
        key: "runtimeMapProviderTileTemplate",
        label: "runtime_map_provider_tile_template_changed",
      },
      {
        key: "runtimeNextPublicMapTileUrlTemplate",
        label: "runtime_next_public_map_tile_url_template_changed",
      },
    ];
    for (const { key, label } of fields) {
      if (before[key] !== after[key]) {
        mismatches.push(label);
      }
    }
  }

  return {
    consistent: mismatches.length === 0,
    mismatches,
  };
}

export function extractCallcenterPageChunkPaths(html: string): string[] {
  const matches = new Set<string>();
  const primaryRegex =
    /\/_next\/static\/chunks\/app\/callcenter\/page-[^"'\s<>\\)]+\.js/g;
  for (const match of html.matchAll(primaryRegex)) {
    const path = match[0];
    if (!path.includes("..")) {
      matches.add(path);
    }
  }
  if (matches.size === 0) {
    const fallbackRegex =
      /\/_next\/static\/chunks\/[^"'\s<>\\)]*callcenter[^"'\s<>\\)]*\.js/g;
    for (const match of html.matchAll(fallbackRegex)) {
      const path = match[0];
      if (!path.includes("..")) {
        matches.add(path);
      }
    }
  }
  return Array.from(matches).sort();
}

const COMPILED_CALLCENTER_MOCK_TILE_TEMPLATE_REGEX =
  /(?:["']?NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE["']?)\s*:\s*["']\/mock-map-tiles\/\{z\}\/\{x\}\/\{y\}\.svg["']/;

export function inspectCallcenterBrowserBundleForMockTileTemplate(
  bundleJs: string,
): boolean {
  return COMPILED_CALLCENTER_MOCK_TILE_TEMPLATE_REGEX.test(bundleJs);
}

export interface SharedDevTileProbeResult {
  path: string;
  zoom: number;
  x: number;
  y: number;
  status: number;
  contentType: string | null;
  validSvg: boolean;
  bodySha256: string | null;
  candidateShaHeader: string | null;
  networkError?: string | null;
}

export interface CallcenterBrowserBuildProbe {
  pagePath: string;
  pageStatus: number;
  pageCandidateShaHeader: string | null;
  chunkPath: string | null;
  chunkStatus: number | null;
  chunkCandidateShaHeader: string | null;
  chunkSha256: string | null;
  compiledMockTileTemplatePresent: boolean;
  networkError?: string | null;
}

export interface SharedDevReadbackInput {
  expectedProductSha: string;
  harnessSha: string;
  workflowSha: string;
  gcpProjectId: string | null;
  gcpRegion: string | null;
  serviceName: string | null;
  authAvailable: boolean;
  authMissingItems: string[];
  wifFailureReason?: string | null;
  serviceUrl: string | null;
  activeRevision: string | null;
  imageUri: string | null;
  servedCandidateSha: string | null;
  runtimeMapProviderMode: string | null;
  runtimeMapProviderTileTemplate: string | null;
  runtimeNextPublicMapTileUrlTemplate: string | null;
  cloudRunBefore?: CloudRunRevisionSnapshot | null;
  cloudRunAfter?: CloudRunRevisionSnapshot | null;
  expectedHistoricalMissingPaths?: readonly string[];
  expectedRootTileSha256?: string | null;
  mapProviderConfigProbe: {
    status: number;
    candidateShaHeader?: string | null;
    provider: string | null;
    enabled: boolean | null;
    browserKeyPresent: boolean | null;
    reasonCode: string | null;
    networkError?: string | null;
  } | null;
  callcenterBrowserBuildProbe?: CallcenterBrowserBuildProbe | null;
  historicalMissingTileProbes: SharedDevTileProbeResult[];
  negativeTileProbe: {
    path: string;
    status: number;
    candidateShaHeader?: string | null;
    networkError?: string | null;
  } | null;
  downloadRouteProbe: {
    path: string;
    status: number;
    errorCode: string | null;
    candidateShaHeader?: string | null;
    networkError?: string | null;
  } | null;
}

export interface SharedDevReadbackEvaluation {
  taskId: string;
  parentTaskId: string;
  evidenceKind: "shared_dev_cloud_run_readback";
  status:
    | "passed_configured_mock"
    | "blocked_missing_identity"
    | "blocked_missing_mock_config"
    | "failed_sha_or_probe_mismatch";
  failClosed: boolean;
  sharedDevMockModeReady: boolean;
  parentTaskAcceptanceGranted: false;
  provenance: {
    expectedProductSha: string;
    harnessSha: string;
    workflowSha: string;
    servedCandidateSha: string | null;
    servedShaMatchesExpected: boolean;
    servingRevisionCandidateSha: string | null;
    servingRevisionShaMatchesExpected: boolean;
  };
  cloudRun: {
    gcpProjectId: string | null;
    gcpRegion: string | null;
    serviceName: string | null;
    serviceUrl: string | null;
    activeRevision: string | null;
    servingRevision: string | null;
    latestReadyRevisionName: string | null;
    servingTrafficPercent: number | null;
    single100PercentTraffic: boolean;
    beforeAfterConsistent: boolean;
    beforeAfterMismatches: string[];
    imageUri: string | null;
    revisionCandidateSha: string | null;
    runtimeMapProviderMode: string | null;
    runtimeMapProviderTileTemplate: string | null;
    runtimeNextPublicMapTileUrlTemplate: string | null;
    beforeSnapshot: CloudRunRevisionSnapshot | null;
    afterSnapshot: CloudRunRevisionSnapshot | null;
  };
  probes: {
    mapProviderConfig: SharedDevReadbackInput["mapProviderConfigProbe"];
    callcenterBrowserBuild: CallcenterBrowserBuildProbe | null;
    historicalMissingTiles: {
      expectedCount: number;
      probedCount: number;
      uniqueInventoryPassedCount: number;
      passedSvg200Count: number;
      failedPaths: string[];
      duplicatePaths: string[];
      unexpectedPaths: string[];
      missingExpectedPaths: string[];
      staleVersionPaths: string[];
    };
    negativeNonCoordinateTile: SharedDevReadbackInput["negativeTileProbe"];
    originalDownloadRoute: SharedDevReadbackInput["downloadRouteProbe"];
  };
  missingPrerequisites: string[];
  summary: string;
}

export function evaluateSharedDevReadback(
  input: SharedDevReadbackInput,
): SharedDevReadbackEvaluation {
  const missingPrerequisites: string[] = [];
  const before = input.cloudRunBefore ?? null;
  const after = input.cloudRunAfter ?? null;
  const consistency = compareCloudRunBeforeAfter(before, after);

  const effectiveServiceUrl = before?.serviceUrl ?? input.serviceUrl;
  const effectiveServingRevision = before?.servingRevision ?? null;
  const effectiveActiveRevision =
    effectiveServingRevision ?? input.activeRevision;
  const effectiveImageUri = before?.imageUri ?? input.imageUri;
  const effectiveRevisionCandidateSha = before?.revisionCandidateSha ?? null;
  const effectiveRuntimeMapProviderMode =
    before?.runtimeMapProviderMode ?? input.runtimeMapProviderMode;
  const effectiveRuntimeMapProviderTileTemplate =
    before?.runtimeMapProviderTileTemplate ??
    input.runtimeMapProviderTileTemplate;
  const effectiveRuntimeNextPublicMapTileUrlTemplate =
    before?.runtimeNextPublicMapTileUrlTemplate ??
    input.runtimeNextPublicMapTileUrlTemplate;

  const hasPermissionDeniedReadback =
    before?.errorCode === "gcloud_permission_denied" ||
    after?.errorCode === "gcloud_permission_denied";
  const identityBlocked =
    !input.authAvailable ||
    Boolean(input.wifFailureReason) ||
    hasPermissionDeniedReadback;

  if (!input.authAvailable) {
    missingPrerequisites.push(
      "shared_dev_missing_authorized_wif_or_cloud_run_identity",
    );
    for (const item of input.authMissingItems) {
      missingPrerequisites.push(`missing_env_or_secret:${item}`);
    }
  }
  if (input.wifFailureReason) {
    missingPrerequisites.push(
      `shared_dev_wif_failure:${sanitizeReceiptErrorMessage(input.wifFailureReason, 160)}`,
    );
  }
  if (hasPermissionDeniedReadback) {
    missingPrerequisites.push(
      "shared_dev_cloud_run_describe_permission_denied",
    );
  }

  const servedShaMatchesExpected =
    Boolean(input.servedCandidateSha) &&
    input.servedCandidateSha === input.expectedProductSha;
  const servingRevisionShaMatchesExpected = Boolean(
    before?.ok &&
    after?.ok &&
    before.revisionCandidateSha === input.expectedProductSha &&
    after.revisionCandidateSha === input.expectedProductSha,
  );

  const beforeOk = Boolean(
    before?.ok &&
    before.single100PercentTraffic &&
    before.serviceUrlValid &&
    before.servingRevision,
  );
  const afterOk = Boolean(
    after?.ok &&
    after.single100PercentTraffic &&
    after.serviceUrlValid &&
    after.servingRevision,
  );
  const cloudRunRevisionOk =
    beforeOk &&
    afterOk &&
    consistency.consistent &&
    servingRevisionShaMatchesExpected;

  if (!identityBlocked) {
    if (!before) {
      missingPrerequisites.push("shared_dev_missing_cloud_run_before_readback");
    } else if (!before.ok) {
      missingPrerequisites.push(
        `shared_dev_cloud_run_before_readback_failed:${before.errorCode ?? "unknown"}`,
      );
    } else {
      if (!before.serviceUrlValid) {
        missingPrerequisites.push("shared_dev_invalid_cloud_run_service_url");
      }
      if (!before.single100PercentTraffic) {
        missingPrerequisites.push(
          "shared_dev_traffic_not_single_100_percent_revision",
        );
      }
      if (before.revisionCandidateSha !== input.expectedProductSha) {
        missingPrerequisites.push(
          `shared_dev_serving_revision_sha_mismatch:expected=${input.expectedProductSha}:actual=${before.revisionCandidateSha ?? "missing"}`,
        );
      }
    }

    if (!after) {
      missingPrerequisites.push("shared_dev_missing_cloud_run_after_readback");
    } else if (!after.ok) {
      missingPrerequisites.push(
        `shared_dev_cloud_run_after_readback_failed:${after.errorCode ?? "unknown"}`,
      );
    } else if (!after.single100PercentTraffic) {
      missingPrerequisites.push(
        "shared_dev_after_traffic_not_single_100_percent_revision",
      );
    }

    if (before?.ok && after?.ok && !consistency.consistent) {
      missingPrerequisites.push(
        `shared_dev_serving_revision_changed_during_probes:${consistency.mismatches.join(",")}`,
      );
    }

    if (!servedShaMatchesExpected) {
      missingPrerequisites.push(
        `shared_dev_served_sha_mismatch:expected=${input.expectedProductSha}:actual=${input.servedCandidateSha ?? "missing"}`,
      );
    }
  }

  const normalizedMode = (effectiveRuntimeMapProviderMode ?? "")
    .trim()
    .toLowerCase();
  if (!identityBlocked && normalizedMode !== "mock") {
    missingPrerequisites.push(
      `shared_dev_runtime_map_provider_mode_is_${normalizedMode || "unset"}_not_mock`,
    );
  }

  const mapConfig = input.mapProviderConfigProbe;
  const mapConfigCandidateSha =
    mapConfig?.candidateShaHeader === undefined
      ? input.servedCandidateSha
      : mapConfig.candidateShaHeader;
  const mapProviderConfigHttpOk = Boolean(
    mapConfig &&
    !mapConfig.networkError &&
    mapConfig.status === 200 &&
    mapConfigCandidateSha === input.expectedProductSha,
  );
  const mapProviderConfigMockOk = Boolean(
    mapProviderConfigHttpOk &&
    mapConfig &&
    mapConfig.provider === "fallback" &&
    mapConfig.enabled === false &&
    mapConfig.browserKeyPresent === false &&
    mapConfig.reasonCode === "provider_not_external",
  );

  if (!identityBlocked) {
    if (!mapConfig) {
      missingPrerequisites.push("shared_dev_map_provider_config_probe_missing");
    } else {
      if (mapConfig.networkError) {
        missingPrerequisites.push(
          `shared_dev_map_provider_config_network_error:${sanitizeReceiptErrorMessage(mapConfig.networkError, 120)}`,
        );
      }
      if (mapConfig.status !== 200) {
        missingPrerequisites.push(
          `shared_dev_map_provider_config_http_status:${mapConfig.status}`,
        );
      }
      if (mapConfigCandidateSha !== input.expectedProductSha) {
        missingPrerequisites.push(
          `shared_dev_map_provider_config_sha_mismatch:expected=${input.expectedProductSha}:actual=${mapConfigCandidateSha ?? "missing"}`,
        );
      }
      if (mapProviderConfigHttpOk && !mapProviderConfigMockOk) {
        missingPrerequisites.push(
          `shared_dev_map_provider_config_is_${mapConfig.provider ?? "unknown"}_not_fallback`,
        );
      }
    }
  }

  const browserProbe = input.callcenterBrowserBuildProbe ?? null;
  const browserProbeTransportOk = !browserProbe
    ? true
    : !browserProbe.networkError &&
      browserProbe.pageStatus === 200 &&
      browserProbe.pageCandidateShaHeader === input.expectedProductSha &&
      (browserProbe.chunkPath === null ||
        (browserProbe.chunkStatus === 200 &&
          browserProbe.chunkCandidateShaHeader === input.expectedProductSha));
  const browserBuildMockTemplateOk = Boolean(
    browserProbe &&
    browserProbeTransportOk &&
    browserProbe.chunkPath !== null &&
    browserProbe.compiledMockTileTemplatePresent === true,
  );

  if (!identityBlocked) {
    if (browserProbe && !browserProbeTransportOk) {
      if (browserProbe.networkError) {
        missingPrerequisites.push(
          `shared_dev_callcenter_browser_probe_network_error:${sanitizeReceiptErrorMessage(browserProbe.networkError, 120)}`,
        );
      }
      if (browserProbe.pageStatus !== 200) {
        missingPrerequisites.push(
          `shared_dev_callcenter_page_http_status:${browserProbe.pageStatus}`,
        );
      }
      if (browserProbe.pageCandidateShaHeader !== input.expectedProductSha) {
        missingPrerequisites.push(
          `shared_dev_callcenter_page_sha_mismatch:expected=${input.expectedProductSha}:actual=${browserProbe.pageCandidateShaHeader ?? "missing"}`,
        );
      }
      if (browserProbe.chunkPath !== null && browserProbe.chunkStatus !== 200) {
        missingPrerequisites.push(
          `shared_dev_callcenter_chunk_http_status:${browserProbe.chunkStatus ?? "not_run"}`,
        );
      }
      if (
        browserProbe.chunkPath !== null &&
        browserProbe.chunkCandidateShaHeader !== input.expectedProductSha
      ) {
        missingPrerequisites.push(
          `shared_dev_callcenter_chunk_sha_mismatch:expected=${input.expectedProductSha}:actual=${browserProbe.chunkCandidateShaHeader ?? "missing"}`,
        );
      }
    } else if (!browserBuildMockTemplateOk) {
      missingPrerequisites.push(
        "shared_dev_browser_build_missing_next_public_map_tile_url_template",
      );
      if (
        (effectiveRuntimeMapProviderTileTemplate ?? "").trim() ===
          EXPECTED_MOCK_TILE_URL_TEMPLATE ||
        (effectiveRuntimeNextPublicMapTileUrlTemplate ?? "").trim() ===
          EXPECTED_MOCK_TILE_URL_TEMPLATE
      ) {
        missingPrerequisites.push(
          "shared_dev_runtime_tile_template_does_not_prove_browser_build",
        );
      }
    }
  }

  const expectedTilePaths =
    input.expectedHistoricalMissingPaths ??
    EXPECTED_HISTORICAL_MISSING_TILE_PATHS;
  const expectedTileSet = new Set(expectedTilePaths);
  const seenTilePaths = new Set<string>();
  const duplicatePaths: string[] = [];
  const unexpectedPaths: string[] = [];
  const staleVersionPaths: string[] = [];
  const failedTilePaths: string[] = [];
  const passedUniqueInventoryPaths = new Set<string>();

  for (const probe of input.historicalMissingTileProbes) {
    const isDuplicate = seenTilePaths.has(probe.path);
    if (isDuplicate) {
      duplicatePaths.push(probe.path);
    } else {
      seenTilePaths.add(probe.path);
    }

    const inExpectedInventory = expectedTileSet.has(probe.path);
    if (!inExpectedInventory) {
      unexpectedPaths.push(probe.path);
    }

    const expectedCoordPath = `/mock-map-tiles/${probe.zoom}/${probe.x}/${probe.y}.svg`;
    const versionOk = probe.candidateShaHeader === input.expectedProductSha;
    if (!versionOk) {
      staleVersionPaths.push(probe.path);
    }

    const contentTypeOk = (probe.contentType ?? "")
      .toLowerCase()
      .includes("image/svg+xml");
    const bodyShaOk =
      typeof probe.bodySha256 === "string" &&
      /^[0-9a-f]{64}$/.test(probe.bodySha256) &&
      (!input.expectedRootTileSha256 ||
        probe.bodySha256 === input.expectedRootTileSha256);

    const probeOk =
      !probe.networkError &&
      probe.status === 200 &&
      probe.validSvg &&
      contentTypeOk &&
      bodyShaOk &&
      versionOk &&
      inExpectedInventory &&
      probe.path === expectedCoordPath;

    if (!probeOk) {
      failedTilePaths.push(probe.path);
    } else if (!isDuplicate) {
      passedUniqueInventoryPaths.add(probe.path);
    }
  }

  const missingExpectedPaths = expectedTilePaths.filter(
    (path) => !passedUniqueInventoryPaths.has(path),
  );
  const uniqueInventoryPassedCount = passedUniqueInventoryPaths.size;
  const tilesOk =
    expectedTilePaths.length === EXPECTED_HISTORICAL_MISSING_TOTAL &&
    input.historicalMissingTileProbes.length ===
      EXPECTED_HISTORICAL_MISSING_TOTAL &&
    duplicatePaths.length === 0 &&
    unexpectedPaths.length === 0 &&
    staleVersionPaths.length === 0 &&
    failedTilePaths.length === 0 &&
    missingExpectedPaths.length === 0 &&
    uniqueInventoryPassedCount === EXPECTED_HISTORICAL_MISSING_TOTAL;

  const negativeTile = input.negativeTileProbe;
  const negativeTileShaOk =
    negativeTile?.candidateShaHeader === undefined ||
    negativeTile.candidateShaHeader === input.expectedProductSha;
  const negativeTileOk = Boolean(
    negativeTile &&
    !negativeTile.networkError &&
    negativeTile.status === 404 &&
    negativeTileShaOk,
  );

  const downloadProbe = input.downloadRouteProbe;
  const downloadRouteShaOk =
    downloadProbe?.candidateShaHeader === undefined ||
    downloadProbe.candidateShaHeader === input.expectedProductSha;
  const downloadRouteOk = Boolean(
    downloadProbe &&
    !downloadProbe.networkError &&
    downloadProbe.status === 400 &&
    downloadProbe.errorCode === "CONTROLLED_DOWNLOAD_LINK_INCOMPLETE" &&
    downloadRouteShaOk,
  );

  if (!identityBlocked) {
    if (duplicatePaths.length > 0) {
      missingPrerequisites.push(
        `shared_dev_duplicate_historical_tile_probes:${duplicatePaths.length}`,
      );
    }
    if (unexpectedPaths.length > 0) {
      missingPrerequisites.push(
        `shared_dev_unexpected_historical_tile_paths:${unexpectedPaths.length}`,
      );
    }
    if (staleVersionPaths.length > 0) {
      missingPrerequisites.push(
        `shared_dev_stale_or_missing_tile_candidate_sha:${staleVersionPaths.length}`,
      );
    }
    if (!tilesOk) {
      missingPrerequisites.push(
        `shared_dev_historical_missing_tiles_incomplete:${uniqueInventoryPassedCount}/${EXPECTED_HISTORICAL_MISSING_TOTAL}`,
      );
    }
    if (!negativeTileOk) {
      missingPrerequisites.push(
        negativeTile?.networkError
          ? `shared_dev_negative_tile_probe_network_error:${sanitizeReceiptErrorMessage(negativeTile.networkError, 120)}`
          : !negativeTileShaOk
            ? `shared_dev_negative_tile_probe_sha_mismatch:actual=${negativeTile?.candidateShaHeader ?? "missing"}`
            : `shared_dev_negative_tile_probe_unexpected_status:${negativeTile?.status ?? "not_run"}`,
      );
    }
    if (!downloadRouteOk) {
      missingPrerequisites.push(
        downloadProbe?.networkError
          ? `shared_dev_download_route_probe_network_error:${sanitizeReceiptErrorMessage(downloadProbe.networkError, 120)}`
          : !downloadRouteShaOk
            ? `shared_dev_download_route_probe_sha_mismatch:actual=${downloadProbe?.candidateShaHeader ?? "missing"}`
            : `shared_dev_download_route_probe_unexpected:${downloadProbe?.status ?? "not_run"}:${downloadProbe?.errorCode ?? "none"}`,
      );
    }
  }

  let status: SharedDevReadbackEvaluation["status"];
  if (identityBlocked) {
    status = "blocked_missing_identity";
  } else if (
    !cloudRunRevisionOk ||
    !servedShaMatchesExpected ||
    !mapProviderConfigHttpOk ||
    !browserProbeTransportOk ||
    !tilesOk ||
    !negativeTileOk ||
    !downloadRouteOk
  ) {
    status = "failed_sha_or_probe_mismatch";
  } else if (
    normalizedMode !== "mock" ||
    !mapProviderConfigMockOk ||
    !browserBuildMockTemplateOk
  ) {
    status = "blocked_missing_mock_config";
  } else {
    status = "passed_configured_mock";
  }

  const sharedDevMockModeReady = status === "passed_configured_mock";
  const failClosed = !sharedDevMockModeReady;

  const summary =
    status === "blocked_missing_identity"
      ? "Fail closed: shared-dev private Ops Console readback lacks authorized WIF/GCP identity or Cloud Run readback permission; parent task acceptance remains pending."
      : status === "blocked_missing_mock_config"
        ? `Fail closed: Cloud Run ${input.serviceName ?? "drts-dev-ops-console-web"} serving revision ${effectiveActiveRevision ?? "unknown"} serves ${uniqueInventoryPassedCount}/${EXPECTED_HISTORICAL_MISSING_TOTAL} unique same-version Banqiao mock tiles as 200 SVG, but live serving revision or compiled Callcenter browser build is not configured in mock tile mode (mode=${normalizedMode || "unset"}, browserBuildVerified=${String(browserBuildMockTemplateOk)}); parent task acceptance remains pending.`
        : status === "failed_sha_or_probe_mismatch"
          ? "Fail closed: shared-dev Cloud Run readback observed serving-revision traffic/consistency error, SHA mismatch, network error, or route/tile/provider probe failure; parent task acceptance remains pending."
          : "Shared-dev Cloud Run readback matched 100%-traffic serving revision before/after consistency, immutable product SHA across every probe, mock provider HTTP 200 fallback, compiled Callcenter browser mock tile template, 22/22 unique historical Banqiao SVG 200 tiles, and intact download rewrite; authenticated browser acceptance remains governed by separate browser evidence.";

  return {
    taskId: TASK_ID,
    parentTaskId: PARENT_TASK_ID,
    evidenceKind: "shared_dev_cloud_run_readback",
    status,
    failClosed,
    sharedDevMockModeReady,
    parentTaskAcceptanceGranted: false,
    provenance: {
      expectedProductSha: input.expectedProductSha,
      harnessSha: input.harnessSha,
      workflowSha: input.workflowSha,
      servedCandidateSha: input.servedCandidateSha,
      servedShaMatchesExpected,
      servingRevisionCandidateSha: effectiveRevisionCandidateSha,
      servingRevisionShaMatchesExpected,
    },
    cloudRun: {
      gcpProjectId: input.gcpProjectId,
      gcpRegion: input.gcpRegion,
      serviceName: input.serviceName,
      serviceUrl: effectiveServiceUrl,
      activeRevision: effectiveActiveRevision,
      servingRevision: effectiveServingRevision,
      latestReadyRevisionName: before?.latestReadyRevisionName ?? null,
      servingTrafficPercent: before?.servingTrafficPercent ?? null,
      single100PercentTraffic: Boolean(
        before?.single100PercentTraffic &&
        (after === null || after.single100PercentTraffic),
      ),
      beforeAfterConsistent: consistency.consistent,
      beforeAfterMismatches: consistency.mismatches,
      imageUri: effectiveImageUri,
      revisionCandidateSha: effectiveRevisionCandidateSha,
      runtimeMapProviderMode: effectiveRuntimeMapProviderMode,
      runtimeMapProviderTileTemplate: effectiveRuntimeMapProviderTileTemplate,
      runtimeNextPublicMapTileUrlTemplate:
        effectiveRuntimeNextPublicMapTileUrlTemplate,
      beforeSnapshot: before,
      afterSnapshot: after,
    },
    probes: {
      mapProviderConfig: mapConfig,
      callcenterBrowserBuild: browserProbe,
      historicalMissingTiles: {
        expectedCount: EXPECTED_HISTORICAL_MISSING_TOTAL,
        probedCount: input.historicalMissingTileProbes.length,
        uniqueInventoryPassedCount,
        passedSvg200Count: uniqueInventoryPassedCount,
        failedPaths: failedTilePaths,
        duplicatePaths,
        unexpectedPaths,
        missingExpectedPaths,
        staleVersionPaths,
      },
      negativeNonCoordinateTile: negativeTile,
      originalDownloadRoute: downloadProbe,
    },
    missingPrerequisites,
    summary,
  };
}
