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

export interface HistoricalMissingTile {
  zoom: number;
  x: number;
  y: number;
  path: string;
}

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

export function isValidCommitSha(value: string | undefined | null): boolean {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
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
  serviceUrl: string | null;
  activeRevision: string | null;
  imageUri: string | null;
  servedCandidateSha: string | null;
  runtimeMapProviderMode: string | null;
  runtimeMapProviderTileTemplate: string | null;
  runtimeNextPublicMapTileUrlTemplate: string | null;
  mapProviderConfigProbe: {
    status: number;
    provider: string | null;
    enabled: boolean | null;
    browserKeyPresent: boolean | null;
    reasonCode: string | null;
  } | null;
  historicalMissingTileProbes: SharedDevTileProbeResult[];
  negativeTileProbe: {
    path: string;
    status: number;
  } | null;
  downloadRouteProbe: {
    path: string;
    status: number;
    errorCode: string | null;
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
  };
  cloudRun: {
    gcpProjectId: string | null;
    gcpRegion: string | null;
    serviceName: string | null;
    serviceUrl: string | null;
    activeRevision: string | null;
    imageUri: string | null;
    runtimeMapProviderMode: string | null;
    runtimeMapProviderTileTemplate: string | null;
    runtimeNextPublicMapTileUrlTemplate: string | null;
  };
  probes: {
    mapProviderConfig: SharedDevReadbackInput["mapProviderConfigProbe"];
    historicalMissingTiles: {
      expectedCount: number;
      probedCount: number;
      passedSvg200Count: number;
      failedPaths: string[];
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

  if (!input.authAvailable) {
    missingPrerequisites.push(
      "shared_dev_missing_authorized_wif_or_cloud_run_identity",
    );
    for (const item of input.authMissingItems) {
      missingPrerequisites.push(`missing_env_or_secret:${item}`);
    }
  }

  const servedShaMatchesExpected =
    Boolean(input.servedCandidateSha) &&
    input.servedCandidateSha === input.expectedProductSha;

  if (input.authAvailable && !servedShaMatchesExpected) {
    missingPrerequisites.push(
      `shared_dev_served_sha_mismatch:expected=${input.expectedProductSha}:actual=${input.servedCandidateSha ?? "missing"}`,
    );
  }

  const normalizedMode = (input.runtimeMapProviderMode ?? "")
    .trim()
    .toLowerCase();
  if (input.authAvailable && normalizedMode !== "mock") {
    missingPrerequisites.push(
      `shared_dev_runtime_map_provider_mode_is_${normalizedMode || "unset"}_not_mock`,
    );
  }

  const hasExplicitMockTemplate =
    (input.runtimeNextPublicMapTileUrlTemplate ?? "").trim() ===
      EXPECTED_MOCK_TILE_URL_TEMPLATE ||
    (input.runtimeMapProviderTileTemplate ?? "").trim() ===
      EXPECTED_MOCK_TILE_URL_TEMPLATE;
  if (input.authAvailable && !hasExplicitMockTemplate) {
    missingPrerequisites.push(
      "shared_dev_missing_mock_tile_url_template_config_for_production_callcenter_client_bundle",
    );
  }

  if (
    input.authAvailable &&
    input.mapProviderConfigProbe &&
    input.mapProviderConfigProbe.provider !== "fallback"
  ) {
    missingPrerequisites.push(
      `shared_dev_map_provider_config_is_${input.mapProviderConfigProbe.provider ?? "unknown"}_not_fallback`,
    );
  }

  const failedTilePaths = input.historicalMissingTileProbes
    .filter((probe) => probe.status !== 200 || !probe.validSvg)
    .map((probe) => probe.path);
  const passedSvg200Count =
    input.historicalMissingTileProbes.length - failedTilePaths.length;

  const tilesOk =
    input.historicalMissingTileProbes.length ===
      EXPECTED_HISTORICAL_MISSING_TOTAL && failedTilePaths.length === 0;
  const negativeTileOk = input.negativeTileProbe?.status === 404;
  const downloadRouteOk =
    input.downloadRouteProbe?.status === 400 &&
    input.downloadRouteProbe.errorCode ===
      "CONTROLLED_DOWNLOAD_LINK_INCOMPLETE";

  if (input.authAvailable && !tilesOk) {
    missingPrerequisites.push(
      `shared_dev_historical_missing_tiles_incomplete:${passedSvg200Count}/${EXPECTED_HISTORICAL_MISSING_TOTAL}`,
    );
  }
  if (input.authAvailable && !negativeTileOk) {
    missingPrerequisites.push(
      `shared_dev_negative_tile_probe_unexpected_status:${input.negativeTileProbe?.status ?? "not_run"}`,
    );
  }
  if (input.authAvailable && !downloadRouteOk) {
    missingPrerequisites.push(
      `shared_dev_download_route_probe_unexpected:${input.downloadRouteProbe?.status ?? "not_run"}:${input.downloadRouteProbe?.errorCode ?? "none"}`,
    );
  }

  let status: SharedDevReadbackEvaluation["status"];
  if (!input.authAvailable) {
    status = "blocked_missing_identity";
  } else if (
    !servedShaMatchesExpected ||
    !tilesOk ||
    !negativeTileOk ||
    !downloadRouteOk
  ) {
    status = "failed_sha_or_probe_mismatch";
  } else if (
    normalizedMode !== "mock" ||
    !hasExplicitMockTemplate ||
    input.mapProviderConfigProbe?.provider !== "fallback"
  ) {
    status = "blocked_missing_mock_config";
  } else {
    status = "passed_configured_mock";
  }

  const sharedDevMockModeReady = status === "passed_configured_mock";
  const failClosed = !sharedDevMockModeReady;

  const summary = !input.authAvailable
    ? "Fail closed: shared-dev private Ops Console readback lacks authorized WIF/GCP identity; parent task acceptance remains pending."
    : status === "blocked_missing_mock_config"
      ? `Fail closed: Cloud Run ${input.serviceName ?? "drts-dev-ops-console-web"} serves ${passedSvg200Count}/${EXPECTED_HISTORICAL_MISSING_TOTAL} historical Banqiao mock tiles as 200 SVG, but live runtime is not configured in mock tile mode (${normalizedMode || "unset"}); parent task acceptance remains pending.`
      : status === "failed_sha_or_probe_mismatch"
        ? "Fail closed: shared-dev Cloud Run readback observed SHA mismatch or route/tile probe failure; parent task acceptance remains pending."
        : "Shared-dev Cloud Run readback matched immutable product SHA, mock tile configuration, 22/22 historical Banqiao SVG 200 tiles, and intact download rewrite; authenticated browser acceptance remains governed by separate browser evidence.";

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
    },
    cloudRun: {
      gcpProjectId: input.gcpProjectId,
      gcpRegion: input.gcpRegion,
      serviceName: input.serviceName,
      serviceUrl: input.serviceUrl,
      activeRevision: input.activeRevision,
      imageUri: input.imageUri,
      runtimeMapProviderMode: input.runtimeMapProviderMode,
      runtimeMapProviderTileTemplate: input.runtimeMapProviderTileTemplate,
      runtimeNextPublicMapTileUrlTemplate:
        input.runtimeNextPublicMapTileUrlTemplate,
    },
    probes: {
      mapProviderConfig: input.mapProviderConfigProbe,
      historicalMissingTiles: {
        expectedCount: EXPECTED_HISTORICAL_MISSING_TOTAL,
        probedCount: input.historicalMissingTileProbes.length,
        passedSvg200Count,
        failedPaths: failedTilePaths,
      },
      negativeNonCoordinateTile: input.negativeTileProbe,
      originalDownloadRoute: input.downloadRouteProbe,
    },
    missingPrerequisites,
    summary,
  };
}
