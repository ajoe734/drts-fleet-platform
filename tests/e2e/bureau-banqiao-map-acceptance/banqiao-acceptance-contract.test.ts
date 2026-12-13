import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  BANQIAO_CASE,
  EXPECTED_CALLCENTER_VIEWPORT,
  EXPECTED_DISPATCH_VIEWPORT,
  EXPECTED_HISTORICAL_MISSING_COUNTS_BY_ZOOM,
  EXPECTED_HISTORICAL_MISSING_TILES,
  EXPECTED_HISTORICAL_MISSING_TOTAL,
  EXPECTED_MOCK_TILE_TREE_SHA,
  EXPECTED_MOCK_TILE_URL_TEMPLATE,
  EXPECTED_PACKAGED_TILE_COUNT,
  PARENT_CANDIDATE_SHA,
  PARENT_MERGE_SHA,
  PRODUCT_MAP_TRACKED_FILES,
  assertNoSensitiveData,
  buildCloudRunRevisionSnapshot,
  collectTrackedProductFileHashes,
  compareCloudRunBeforeAfter,
  evaluateSharedDevReadback,
  extractCallcenterPageChunkPaths,
  findSensitiveDataViolations,
  inspectCallcenterBrowserBundleForMockTileTemplate,
  isValidCommitSha,
  isValidSchematicMapTileSvg,
  loadBanqiaoTileInventory,
  parseCloudRunRevisionMetadata,
  parseCloudRunServiceTraffic,
  sanitizeReceiptErrorMessage,
  sha256Hex,
  type CloudRunRevisionSnapshot,
  type SharedDevReadbackInput,
} from "./banqiao-acceptance-contract";
import {
  captureCloudRunRevisionSnapshot,
  runSharedDevBeforePhase,
  runSharedDevReadback,
  safeFetchWithIdToken,
} from "./shared-dev-readback";

const REPO_ROOT = resolve(__dirname, "../../..");
const WORKFLOW_PATH = resolve(
  REPO_ROOT,
  ".github/workflows/bureau-banqiao-map-acceptance.yml",
);
const PLAYWRIGHT_CONFIG_PATH = resolve(__dirname, "playwright.config.ts");
const ACCEPTANCE_SPEC_PATH = resolve(
  __dirname,
  "bureau-banqiao-map.acceptance.ts",
);
const SHARED_DEV_SCRIPT_PATH = resolve(__dirname, "shared-dev-readback.ts");
const BUREAU_EXTERNAL_MAP_FIXTURE = resolve(
  REPO_ROOT,
  "tests/e2e/pax-bureau-acceptance/external-map-port.cjs",
);

const ROOT_SVG_BODY = readFileSync(
  resolve(REPO_ROOT, "apps/ops-console-web/public/mock-map-tiles/0/0/0.svg"),
  "utf8",
);
const ROOT_SVG_SHA256 = sha256Hex(ROOT_SVG_BODY);
const OPS_URL = "https://drts-dev-ops-console-web-r6ykdme3wa-uc.a.run.app";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRevisionSnapshot(
  phase: "before" | "after",
  overrides: Partial<CloudRunRevisionSnapshot> = {},
): CloudRunRevisionSnapshot {
  return {
    phase,
    capturedAt: "2026-12-03T15:00:00.000Z",
    ok: true,
    errorCode: null,
    errorMessage: null,
    gcpProjectId: "drts-dev-devcc-20260825",
    gcpRegion: "us-central1",
    serviceName: "drts-dev-ops-console-web",
    serviceUrl: OPS_URL,
    serviceUrlValid: true,
    latestReadyRevisionName: "drts-dev-ops-console-web-00223-mock",
    latestCreatedRevisionName: "drts-dev-ops-console-web-00223-mock",
    trafficEntries: [
      {
        revisionName: "drts-dev-ops-console-web-00223-mock",
        percent: 100,
        latestRevision: true,
        tag: null,
      },
    ],
    servingRevision: "drts-dev-ops-console-web-00223-mock",
    servingTrafficPercent: 100,
    single100PercentTraffic: true,
    servingMatchesLatestReady: true,
    imageUri:
      "us-central1-docker.pkg.dev/drts-dev-devcc-20260825/drts/ops-console-web:example",
    revisionCandidateSha: PARENT_MERGE_SHA,
    runtimeMapProviderMode: "mock",
    runtimeMapProviderTileTemplate: null,
    runtimeNextPublicMapTileUrlTemplate: EXPECTED_MOCK_TILE_URL_TEMPLATE,
    ...overrides,
  };
}

function makePassingSharedDevInput(
  overrides: Partial<SharedDevReadbackInput> = {},
): SharedDevReadbackInput {
  const inventory = loadBanqiaoTileInventory(REPO_ROOT);
  const all22Ok = inventory.missingTiles.map((tile) => ({
    path: tile.path,
    zoom: tile.zoom,
    x: tile.x,
    y: tile.y,
    status: 200,
    contentType: "image/svg+xml",
    validSvg: true,
    bodySha256: inventory.rootTileSha256,
    candidateShaHeader: PARENT_MERGE_SHA,
    networkError: null,
  }));

  const before = makeRevisionSnapshot("before");
  const after = makeRevisionSnapshot("after");

  return {
    expectedProductSha: PARENT_MERGE_SHA,
    harnessSha: PARENT_CANDIDATE_SHA,
    workflowSha: PARENT_CANDIDATE_SHA,
    gcpProjectId: "drts-dev-devcc-20260825",
    gcpRegion: "us-central1",
    serviceName: "drts-dev-ops-console-web",
    authAvailable: true,
    authMissingItems: [],
    wifFailureReason: null,
    serviceUrl: OPS_URL,
    activeRevision: before.servingRevision,
    imageUri: before.imageUri,
    servedCandidateSha: PARENT_MERGE_SHA,
    runtimeMapProviderMode: "mock",
    runtimeMapProviderTileTemplate: null,
    runtimeNextPublicMapTileUrlTemplate: EXPECTED_MOCK_TILE_URL_TEMPLATE,
    cloudRunBefore: before,
    cloudRunAfter: after,
    expectedHistoricalMissingPaths: inventory.missingTiles.map(
      (tile) => tile.path,
    ),
    expectedRootTileSha256: inventory.rootTileSha256,
    mapProviderConfigProbe: {
      status: 200,
      candidateShaHeader: PARENT_MERGE_SHA,
      provider: "fallback",
      enabled: false,
      browserKeyPresent: false,
      reasonCode: "provider_not_external",
      networkError: null,
    },
    callcenterBrowserBuildProbe: {
      pagePath: "/callcenter",
      pageStatus: 200,
      pageCandidateShaHeader: PARENT_MERGE_SHA,
      chunkPath: "/_next/static/chunks/app/callcenter/page-abc123.js",
      chunkStatus: 200,
      chunkCandidateShaHeader: PARENT_MERGE_SHA,
      chunkSha256: sha256Hex("compiled-chunk"),
      compiledMockTileTemplatePresent: true,
      networkError: null,
    },
    historicalMissingTileProbes: all22Ok,
    negativeTileProbe: {
      path: "/mock-map-tiles/labels.svg",
      status: 404,
      candidateShaHeader: PARENT_MERGE_SHA,
      networkError: null,
    },
    downloadRouteProbe: {
      path: "/downloads/receipt/banqiao-shared-dev-probe",
      status: 400,
      errorCode: "CONTROLLED_DOWNLOAD_LINK_INCOMPLETE",
      candidateShaHeader: PARENT_MERGE_SHA,
      networkError: null,
    },
    ...overrides,
  };
}

describe("BUREAU-BANQIAO-HOSTED-MOCK-TILE-ACCEPTANCE-20261203 contract", () => {
  it("aligns Banqiao coordinates and exact 22 historically missing tiles with the original #3397 fixture and 1212 packaged tiles", () => {
    const fixtureSource = readFileSync(BUREAU_EXTERNAL_MAP_FIXTURE, "utf8");
    expect(fixtureSource).toContain(String(BANQIAO_CASE.pickup.lat));
    expect(fixtureSource).toContain(String(BANQIAO_CASE.pickup.lng));
    expect(fixtureSource).toContain(String(BANQIAO_CASE.dropoff.lat));
    expect(fixtureSource).toContain(String(BANQIAO_CASE.dropoff.lng));

    const inventory = loadBanqiaoTileInventory(REPO_ROOT);
    expect(inventory.packagedCount).toBe(EXPECTED_PACKAGED_TILE_COUNT);
    expect(inventory.missingTiles).toHaveLength(
      EXPECTED_HISTORICAL_MISSING_TOTAL,
    );
    expect(inventory.missingCountsByZoom).toEqual(
      EXPECTED_HISTORICAL_MISSING_COUNTS_BY_ZOOM,
    );
    expect(inventory.missingTiles).toEqual(EXPECTED_HISTORICAL_MISSING_TILES);
    expect(inventory.rootTileSha256).toBe(ROOT_SVG_SHA256);

    const hashes = collectTrackedProductFileHashes(REPO_ROOT);
    expect(Object.keys(hashes)).toEqual([...PRODUCT_MAP_TRACKED_FILES]);
    for (const relPath of PRODUCT_MAP_TRACKED_FILES) {
      expect(hashes[relPath]!.bytes).toBeGreaterThan(0);
      expect(hashes[relPath]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("validates SVG schematic tile bodies, redacts sensitive errors, and blocks sensitive data from receipts", () => {
    expect(isValidSchematicMapTileSvg("image/svg+xml", ROOT_SVG_BODY)).toBe(
      true,
    );
    expect(isValidSchematicMapTileSvg("text/html", ROOT_SVG_BODY)).toBe(false);
    expect(isValidSchematicMapTileSvg("image/svg+xml", "<html></html>")).toBe(
      false,
    );

    expect(isValidCommitSha(PARENT_CANDIDATE_SHA)).toBe(true);
    expect(isValidCommitSha(PARENT_MERGE_SHA)).toBe(true);
    expect(isValidCommitSha("short-sha")).toBe(false);

    const safePayload = {
      productSha: PARENT_MERGE_SHA,
      dispatchViewport: EXPECTED_DISPATCH_VIEWPORT,
      callcenterViewport: EXPECTED_CALLCENTER_VIEWPORT,
      browserKeyPresent: false,
    };
    expect(() => assertNoSensitiveData(safePayload)).not.toThrow();

    expect(
      findSensitiveDataViolations({
        note: "Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
      }),
    ).toEqual(
      expect.arrayContaining(["jwt_or_oidc_token", "bearer_header_value"]),
    );
    expect(
      findSensitiveDataViolations({
        browserKey: "AIzaSyExampleKeyValueThatMustNeverBeLogged12345",
      }),
    ).toEqual(
      expect.arrayContaining(["google_api_key", "secret_token_assignment"]),
    );

    const sanitized = sanitizeReceiptErrorMessage(
      "Fetch failed with Authorization Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890 and AIzaSyExampleKeyValueThatMustNeverBeLogged12345 ?token=secret123",
    );
    expect(() => assertNoSensitiveData({ error: sanitized })).not.toThrow();
    expect(sanitized).not.toContain("eyJhbGci");
    expect(sanitized).not.toContain("AIzaSy");
    expect(sanitized).not.toContain("secret123");
  });

  it("reads Cloud Run metadata strictly from the actual 100%-traffic serving revision (never service.spec.template or non-serving latestReadyRevisionName) and verifies before/after consistency", () => {
    // Reproduces PR #3573 defect (evidence 1425): service.spec.template and
    // latestReadyRevisionName say "ready-new" + mock, while 100% traffic still
    // points to "serving-old" which runs external mode + old SHA.
    const serviceJson = {
      status: {
        url: OPS_URL,
        latestReadyRevisionName: "drts-dev-ops-console-web-ready-new",
        latestCreatedRevisionName: "drts-dev-ops-console-web-ready-new",
        traffic: [
          {
            revisionName: "drts-dev-ops-console-web-serving-old",
            percent: 100,
          },
        ],
      },
      spec: {
        template: {
          spec: {
            containers: [
              {
                image: "example/ready-new",
                env: [
                  { name: "DRTS_CANDIDATE_SHA", value: PARENT_MERGE_SHA },
                  { name: "MAP_PROVIDER_MODE", value: "mock" },
                ],
              },
            ],
          },
        },
      },
    };
    const servingOldRevisionJson = {
      spec: {
        containers: [
          {
            image: "example/serving-old",
            env: [
              { name: "DRTS_CANDIDATE_SHA", value: "1".repeat(40) },
              { name: "MAP_PROVIDER_MODE", value: "external" },
            ],
          },
        ],
      },
    };

    const traffic = parseCloudRunServiceTraffic(
      serviceJson,
      "drts-dev-ops-console-web",
    );
    expect(traffic.servingRevision).toBe(
      "drts-dev-ops-console-web-serving-old",
    );
    expect(traffic.latestReadyRevisionName).toBe(
      "drts-dev-ops-console-web-ready-new",
    );
    expect(traffic.single100PercentTraffic).toBe(true);
    expect(traffic.servingMatchesLatestReady).toBe(false);

    const revMeta = parseCloudRunRevisionMetadata(servingOldRevisionJson);
    expect(revMeta.imageUri).toBe("example/serving-old");
    expect(revMeta.revisionCandidateSha).toBe("1".repeat(40));
    expect(revMeta.runtimeMapProviderMode).toBe("external");

    const queried: Array<{ kind: string; name: string }> = [];
    const captured = captureCloudRunRevisionSnapshot({
      phase: "before",
      gcpProjectId: "drts-dev-devcc-20260825",
      gcpRegion: "us-central1",
      serviceName: "drts-dev-ops-console-web",
      execGcloud: (kind, name) => {
        queried.push({ kind, name });
        return kind === "services"
          ? JSON.stringify(serviceJson)
          : JSON.stringify(servingOldRevisionJson);
      },
    });
    expect(queried).toEqual([
      { kind: "services", name: "drts-dev-ops-console-web" },
      { kind: "revisions", name: "drts-dev-ops-console-web-serving-old" },
    ]);
    expect(captured.ok).toBe(true);
    expect(captured.servingRevision).toBe(
      "drts-dev-ops-console-web-serving-old",
    );
    expect(captured.runtimeMapProviderMode).toBe("external");
    expect(captured.revisionCandidateSha).toBe("1".repeat(40));

    // Split traffic (80/20) must fail closed
    const splitTraffic = buildCloudRunRevisionSnapshot({
      phase: "before",
      gcpProjectId: "drts-dev-devcc-20260825",
      gcpRegion: "us-central1",
      expectedServiceName: "drts-dev-ops-console-web",
      serviceJson: {
        status: {
          url: OPS_URL,
          traffic: [
            { revisionName: "rev-a", percent: 80 },
            { revisionName: "rev-b", percent: 20 },
          ],
        },
      },
      revisionJson: null,
    });
    expect(splitTraffic.ok).toBe(false);
    expect(splitTraffic.single100PercentTraffic).toBe(false);
    expect(splitTraffic.errorCode).toBe(
      "traffic_not_single_100_percent_revision",
    );

    // Before/after drift detection
    const before = makeRevisionSnapshot("before");
    const afterDrifted = makeRevisionSnapshot("after", {
      servingRevision: "drts-dev-ops-console-web-00224-drifted",
      runtimeMapProviderMode: "external",
    });
    const consistency = compareCloudRunBeforeAfter(before, afterDrifted);
    expect(consistency.consistent).toBe(false);
    expect(consistency.mismatches).toEqual(
      expect.arrayContaining([
        "serving_revision_changed",
        "runtime_map_provider_mode_changed",
      ]),
    );
  });

  it("extracts Callcenter browser chunks and verifies compiled NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE without false positives", () => {
    const html = `
      <html><head>
        <script src="/_next/static/chunks/webpack-1234.js"></script>
        <script src="/_next/static/chunks/app/callcenter/page-deadbeef01.js" async></script>
      </head></html>
    `;
    expect(extractCallcenterPageChunkPaths(html)).toEqual([
      "/_next/static/chunks/app/callcenter/page-deadbeef01.js",
    ]);

    const compiledWithMockTemplate =
      'const t=resolveOpsMapTileUrlTemplate({NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE:"/mock-map-tiles/{z}/{x}/{y}.svg",NODE_ENV:"production"});';
    expect(
      inspectCallcenterBrowserBundleForMockTileTemplate(
        compiledWithMockTemplate,
      ),
    ).toBe(true);

    // Even when OPS_MAP_MOCK_TILE_URL_TEMPLATE string exists elsewhere in the bundle,
    // an unconfigured build inlines `void 0` and must return false.
    const compiledWithoutMockTemplate =
      'const OPS_MAP_MOCK_TILE_URL_TEMPLATE="/mock-map-tiles/{z}/{x}/{y}.svg";const t=resolveOpsMapTileUrlTemplate({NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE:void 0,NODE_ENV:"production"});';
    expect(
      inspectCallcenterBrowserBundleForMockTileTemplate(
        compiledWithoutMockTemplate,
      ),
    ).toBe(false);
  });

  it("rejects all PR #3573 negative-case false greens (duplicate coordinate, stale tile version, provider HTTP 503, runtime-only template, before/after drift, missing identity)", () => {
    const control = evaluateSharedDevReadback(makePassingSharedDevInput());
    expect(control.status).toBe("passed_configured_mock");
    expect(control.failClosed).toBe(false);
    expect(control.sharedDevMockModeReady).toBe(true);
    expect(control.parentTaskAcceptanceGranted).toBe(false);
    expect(
      control.probes.historicalMissingTiles.uniqueInventoryPassedCount,
    ).toBe(22);
    expect(() => assertNoSensitiveData(control)).not.toThrow();

    // 1. Duplicate coordinate (evidence 1414 + 1427): 22 entries, 1 repeated, 1 missing
    const baseInput = makePassingSharedDevInput();
    const dupTiles = [
      ...baseInput.historicalMissingTileProbes.slice(0, 21),
      baseInput.historicalMissingTileProbes[0]!,
    ];
    const dupEval = evaluateSharedDevReadback(
      makePassingSharedDevInput({ historicalMissingTileProbes: dupTiles }),
    );
    expect(dupEval.status).toBe("failed_sha_or_probe_mismatch");
    expect(dupEval.failClosed).toBe(true);
    expect(dupEval.probes.historicalMissingTiles.duplicatePaths).toHaveLength(
      1,
    );
    expect(
      dupEval.probes.historicalMissingTiles.missingExpectedPaths,
    ).toHaveLength(1);

    // 2. Wrong content-type header on a tile (evidence 1414)
    const wrongHeaderTiles = [
      ...baseInput.historicalMissingTileProbes.slice(0, 21),
      {
        ...baseInput.historicalMissingTileProbes[21]!,
        contentType: "text/html; charset=utf-8",
      },
    ];
    const wrongHeaderEval = evaluateSharedDevReadback(
      makePassingSharedDevInput({
        historicalMissingTileProbes: wrongHeaderTiles,
      }),
    );
    expect(wrongHeaderEval.status).toBe("failed_sha_or_probe_mismatch");
    expect(wrongHeaderEval.failClosed).toBe(true);

    // 3. One stale tile version (evidence 1427): x-drts-candidate-sha mismatch on 1 of 22 tiles
    const staleTiles = [
      ...baseInput.historicalMissingTileProbes.slice(0, 21),
      {
        ...baseInput.historicalMissingTileProbes[21]!,
        candidateShaHeader: "0".repeat(40),
      },
    ];
    const staleTileEval = evaluateSharedDevReadback(
      makePassingSharedDevInput({ historicalMissingTileProbes: staleTiles }),
    );
    expect(staleTileEval.status).toBe("failed_sha_or_probe_mismatch");
    expect(staleTileEval.failClosed).toBe(true);
    expect(
      staleTileEval.probes.historicalMissingTiles.staleVersionPaths,
    ).toEqual([baseInput.historicalMissingTileProbes[21]!.path]);

    // 4. Provider HTTP 503 (evidence 1414 + 1427): non-200 status must fail even if body says fallback
    const provider503Eval = evaluateSharedDevReadback(
      makePassingSharedDevInput({
        mapProviderConfigProbe: {
          status: 503,
          candidateShaHeader: PARENT_MERGE_SHA,
          provider: "fallback",
          enabled: false,
          browserKeyPresent: false,
          reasonCode: "provider_not_external",
          networkError: null,
        },
      }),
    );
    expect(provider503Eval.status).toBe("failed_sha_or_probe_mismatch");
    expect(provider503Eval.failClosed).toBe(true);
    expect(provider503Eval.missingPrerequisites).toContain(
      "shared_dev_map_provider_config_http_status:503",
    );

    // 5. Server runtime template only — runtime env var does NOT prove browser build (evidence 1414 + 1427)
    const serverRuntimeOnlyEval = evaluateSharedDevReadback(
      makePassingSharedDevInput({
        cloudRunBefore: makeRevisionSnapshot("before", {
          runtimeMapProviderTileTemplate: EXPECTED_MOCK_TILE_URL_TEMPLATE,
          runtimeNextPublicMapTileUrlTemplate: null,
        }),
        cloudRunAfter: makeRevisionSnapshot("after", {
          runtimeMapProviderTileTemplate: EXPECTED_MOCK_TILE_URL_TEMPLATE,
          runtimeNextPublicMapTileUrlTemplate: null,
        }),
        runtimeMapProviderTileTemplate: EXPECTED_MOCK_TILE_URL_TEMPLATE,
        runtimeNextPublicMapTileUrlTemplate: null,
        callcenterBrowserBuildProbe: {
          pagePath: "/callcenter",
          pageStatus: 200,
          pageCandidateShaHeader: PARENT_MERGE_SHA,
          chunkPath: "/_next/static/chunks/app/callcenter/page-abc123.js",
          chunkStatus: 200,
          chunkCandidateShaHeader: PARENT_MERGE_SHA,
          chunkSha256: sha256Hex("unconfigured-chunk"),
          compiledMockTileTemplatePresent: false,
          networkError: null,
        },
      }),
    );
    expect(serverRuntimeOnlyEval.status).toBe("blocked_missing_mock_config");
    expect(serverRuntimeOnlyEval.failClosed).toBe(true);
    expect(serverRuntimeOnlyEval.missingPrerequisites).toEqual(
      expect.arrayContaining([
        "shared_dev_browser_build_missing_next_public_map_tile_url_template",
        "shared_dev_runtime_tile_template_does_not_prove_browser_build",
      ]),
    );

    // 6. Runtime NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE set on Cloud Run without Callcenter browser build proof
    const runtimeNextPublicOnlyEval = evaluateSharedDevReadback(
      makePassingSharedDevInput({
        callcenterBrowserBuildProbe: null,
      }),
    );
    expect(runtimeNextPublicOnlyEval.status).toBe(
      "blocked_missing_mock_config",
    );
    expect(runtimeNextPublicOnlyEval.failClosed).toBe(true);
    expect(runtimeNextPublicOnlyEval.missingPrerequisites).toEqual(
      expect.arrayContaining([
        "shared_dev_browser_build_missing_next_public_map_tile_url_template",
        "shared_dev_runtime_tile_template_does_not_prove_browser_build",
      ]),
    );

    // 7. Before/after revision drift fails closed
    const driftEval = evaluateSharedDevReadback(
      makePassingSharedDevInput({
        cloudRunAfter: makeRevisionSnapshot("after", {
          servingRevision: "drts-dev-ops-console-web-00224-new",
        }),
      }),
    );
    expect(driftEval.status).toBe("failed_sha_or_probe_mismatch");
    expect(driftEval.failClosed).toBe(true);
    expect(driftEval.cloudRun.beforeAfterConsistent).toBe(false);

    // 8. External mode shared-dev (live shared-dev baseline) fails closed as blocked_missing_mock_config
    const externalModeEval = evaluateSharedDevReadback(
      makePassingSharedDevInput({
        cloudRunBefore: makeRevisionSnapshot("before", {
          runtimeMapProviderMode: "external",
          runtimeNextPublicMapTileUrlTemplate: null,
        }),
        cloudRunAfter: makeRevisionSnapshot("after", {
          runtimeMapProviderMode: "external",
          runtimeNextPublicMapTileUrlTemplate: null,
        }),
        runtimeMapProviderMode: "external",
        runtimeNextPublicMapTileUrlTemplate: null,
        mapProviderConfigProbe: {
          status: 200,
          candidateShaHeader: PARENT_MERGE_SHA,
          provider: "google",
          enabled: true,
          browserKeyPresent: true,
          reasonCode: null,
          networkError: null,
        },
        callcenterBrowserBuildProbe: {
          pagePath: "/callcenter",
          pageStatus: 200,
          pageCandidateShaHeader: PARENT_MERGE_SHA,
          chunkPath: "/_next/static/chunks/app/callcenter/page-abc123.js",
          chunkStatus: 200,
          chunkCandidateShaHeader: PARENT_MERGE_SHA,
          chunkSha256: sha256Hex("external-chunk"),
          compiledMockTileTemplatePresent: false,
          networkError: null,
        },
      }),
    );
    expect(externalModeEval.status).toBe("blocked_missing_mock_config");
    expect(externalModeEval.failClosed).toBe(true);
    expect(externalModeEval.missingPrerequisites).toEqual(
      expect.arrayContaining([
        "shared_dev_runtime_map_provider_mode_is_external_not_mock",
        "shared_dev_map_provider_config_is_google_not_fallback",
        "shared_dev_browser_build_missing_next_public_map_tile_url_template",
      ]),
    );

    // 9. Missing identity / WIF failure fails closed as blocked_missing_identity
    const missingIdentity = evaluateSharedDevReadback(
      makePassingSharedDevInput({
        authAvailable: false,
        authMissingItems: ["secrets.DEV_WIF_PROVIDER"],
        cloudRunBefore: null,
        cloudRunAfter: null,
        servedCandidateSha: null,
        mapProviderConfigProbe: null,
        callcenterBrowserBuildProbe: null,
        historicalMissingTileProbes: [],
        negativeTileProbe: null,
        downloadRouteProbe: null,
      }),
    );
    expect(missingIdentity.status).toBe("blocked_missing_identity");
    expect(missingIdentity.failClosed).toBe(true);
    expect(missingIdentity.missingPrerequisites).toContain(
      "shared_dev_missing_authorized_wif_or_cloud_run_identity",
    );
  });

  it("writes concrete safe redacted receipts on WIF failure, network failure, and full before/after probe flows in shared-dev-readback.ts", async () => {
    // 1. WIF auth failure still writes a safe redacted fail-closed receipt
    const wifDir = makeTempDir("banqiao-wif-fail-");
    const wifReceiptPath = join(wifDir, "shared-dev-readback-receipt.json");
    const wifResult = await runSharedDevReadback({
      env: {
        GITHUB_ACTIONS: "true",
        PRODUCT_REPO_ROOT: REPO_ROOT,
        EXPECTED_SHARED_DEV_SHA: PARENT_MERGE_SHA,
        HARNESS_SHA: PARENT_CANDIDATE_SHA,
        WORKFLOW_SHA: PARENT_CANDIDATE_SHA,
        GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        GCP_REGION: "us-central1",
        OPS_CONSOLE_SERVICE: "drts-dev-ops-console-web",
        SHARED_DEV_AUTH_AVAILABLE: "true",
        SHARED_DEV_WIF_AUTH_OUTCOME: "failure",
        SHARED_DEV_RECEIPT_PATH: wifReceiptPath,
        SHARED_DEV_BEFORE_SNAPSHOT_PATH: join(wifDir, "cloud-run-before.json"),
        SHARED_DEV_AFTER_SNAPSHOT_PATH: join(wifDir, "cloud-run-after.json"),
      },
    });
    expect(wifResult.evaluation.status).toBe("blocked_missing_identity");
    expect(wifResult.evaluation.failClosed).toBe(true);
    const persistedWifReceipt = JSON.parse(
      readFileSync(wifReceiptPath, "utf8"),
    ) as { status: string; missingPrerequisites: string[] };
    expect(persistedWifReceipt.status).toBe("blocked_missing_identity");
    expect(persistedWifReceipt.missingPrerequisites).toContain(
      "shared_dev_wif_failure:gcp_wif_auth_outcome_failure",
    );
    expect(() => assertNoSensitiveData(persistedWifReceipt)).not.toThrow();

    // 2. Network error with embedded sensitive token is caught, redacted, and persisted in receipt
    const netProbe = await safeFetchWithIdToken(
      `${OPS_URL}/api/map-provider-config`,
      "dummy-token",
      async () => {
        throw new Error(
          "ECONNREFUSED Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
        );
      },
    );
    expect(netProbe.status).toBe(0);
    expect(netProbe.networkError).toContain("ECONNREFUSED");
    expect(netProbe.networkError).not.toContain("eyJhbGci");
    expect(() => assertNoSensitiveData(netProbe)).not.toThrow();

    // 3. Full before -> probe (with network failure on 1 endpoint) -> after flow writes concrete safe receipt
    const netDir = makeTempDir("banqiao-net-fail-");
    const beforePath = join(netDir, "cloud-run-before.json");
    const afterPath = join(netDir, "cloud-run-after.json");
    const netReceiptPath = join(netDir, "shared-dev-readback-receipt.json");
    const githubOutputPath = join(netDir, "github-output.txt");

    const serviceJson = JSON.stringify({
      status: {
        url: OPS_URL,
        latestReadyRevisionName: "drts-dev-ops-console-web-00223-mock",
        latestCreatedRevisionName: "drts-dev-ops-console-web-00223-mock",
        traffic: [
          {
            revisionName: "drts-dev-ops-console-web-00223-mock",
            percent: 100,
            latestRevision: true,
          },
        ],
      },
    });
    const revisionJson = JSON.stringify({
      spec: {
        containers: [
          {
            image:
              "us-central1-docker.pkg.dev/drts-dev-devcc-20260825/drts/ops-console-web:sha",
            env: [
              { name: "DRTS_CANDIDATE_SHA", value: PARENT_MERGE_SHA },
              { name: "MAP_PROVIDER_MODE", value: "mock" },
            ],
          },
        ],
      },
    });
    const mockExecGcloud = (kind: "services" | "revisions") =>
      kind === "services" ? serviceJson : revisionJson;

    const beforeSnap = await runSharedDevBeforePhase({
      env: {
        GITHUB_ACTIONS: "true",
        GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        GCP_REGION: "us-central1",
        OPS_CONSOLE_SERVICE: "drts-dev-ops-console-web",
        SHARED_DEV_BEFORE_SNAPSHOT_PATH: beforePath,
        GITHUB_OUTPUT: githubOutputPath,
      },
      execGcloud: mockExecGcloud,
    });
    expect(beforeSnap.ok).toBe(true);
    expect(readFileSync(githubOutputPath, "utf8")).toContain(
      `ops_console_url=${OPS_URL}`,
    );

    const netRun = await runSharedDevReadback({
      env: {
        GITHUB_ACTIONS: "true",
        PRODUCT_REPO_ROOT: REPO_ROOT,
        EXPECTED_SHARED_DEV_SHA: PARENT_MERGE_SHA,
        HARNESS_SHA: PARENT_CANDIDATE_SHA,
        WORKFLOW_SHA: PARENT_CANDIDATE_SHA,
        GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        GCP_REGION: "us-central1",
        OPS_CONSOLE_SERVICE: "drts-dev-ops-console-web",
        SHARED_DEV_AUTH_AVAILABLE: "true",
        SHARED_DEV_WIF_AUTH_OUTCOME: "success",
        SHARED_DEV_GCLOUD_SETUP_OUTCOME: "success",
        SHARED_DEV_CLOUD_RUN_BEFORE_OUTCOME: "success",
        SHARED_DEV_ID_TOKEN_OUTCOME: "success",
        SHARED_DEV_OPS_ID_TOKEN: "synthetic-wif-id-token-value",
        SHARED_DEV_BEFORE_SNAPSHOT_PATH: beforePath,
        SHARED_DEV_AFTER_SNAPSHOT_PATH: afterPath,
        SHARED_DEV_RECEIPT_PATH: netReceiptPath,
      },
      execGcloud: mockExecGcloud,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/map-provider-config")) {
          throw new Error(
            "connect ETIMEDOUT Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
          );
        }
        if (url.endsWith("/callcenter")) {
          return new Response(
            '<script src="/_next/static/chunks/app/callcenter/page-a1b2.js"></script>',
            {
              status: 200,
              headers: {
                "content-type": "text/html",
                "x-drts-candidate-sha": PARENT_MERGE_SHA,
              },
            },
          );
        }
        if (url.endsWith("/page-a1b2.js")) {
          return new Response(
            'resolveOpsMapTileUrlTemplate({NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE:"/mock-map-tiles/{z}/{x}/{y}.svg",NODE_ENV:"production"})',
            {
              status: 200,
              headers: {
                "content-type": "application/javascript",
                "x-drts-candidate-sha": PARENT_MERGE_SHA,
              },
            },
          );
        }
        if (url.endsWith("/mock-map-tiles/labels.svg")) {
          return new Response("Not Found", {
            status: 404,
            headers: { "x-drts-candidate-sha": PARENT_MERGE_SHA },
          });
        }
        if (url.includes("/downloads/receipt/")) {
          return new Response(
            JSON.stringify({
              error: { code: "CONTROLLED_DOWNLOAD_LINK_INCOMPLETE" },
            }),
            {
              status: 400,
              headers: {
                "content-type": "application/json",
                "x-drts-candidate-sha": PARENT_MERGE_SHA,
              },
            },
          );
        }
        return new Response(ROOT_SVG_BODY, {
          status: 200,
          headers: {
            "content-type": "image/svg+xml",
            "x-drts-candidate-sha": PARENT_MERGE_SHA,
          },
        });
      },
    });
    expect(netRun.evaluation.status).toBe("failed_sha_or_probe_mismatch");
    expect(netRun.evaluation.failClosed).toBe(true);
    expect(netRun.evaluation.cloudRun.beforeAfterConsistent).toBe(true);
    expect(netRun.evaluation.probes.mapProviderConfig?.networkError).toContain(
      "ETIMEDOUT",
    );
    const persistedNetReceipt = readFileSync(netReceiptPath, "utf8");
    expect(persistedNetReceipt).not.toContain("eyJhbGci");
    expect(persistedNetReceipt).not.toContain("synthetic-wif-id-token-value");
    expect(() =>
      assertNoSensitiveData(JSON.parse(persistedNetReceipt)),
    ).not.toThrow();

    // 4. Full positive before -> probe -> after flow passes configured mock check
    const okDir = makeTempDir("banqiao-ok-flow-");
    const okBeforePath = join(okDir, "cloud-run-before.json");
    const okAfterPath = join(okDir, "cloud-run-after.json");
    const okReceiptPath = join(okDir, "shared-dev-readback-receipt.json");
    await runSharedDevBeforePhase({
      env: {
        GITHUB_ACTIONS: "true",
        GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        GCP_REGION: "us-central1",
        OPS_CONSOLE_SERVICE: "drts-dev-ops-console-web",
        SHARED_DEV_BEFORE_SNAPSHOT_PATH: okBeforePath,
      },
      execGcloud: mockExecGcloud,
    });
    const okRun = await runSharedDevReadback({
      env: {
        GITHUB_ACTIONS: "true",
        PRODUCT_REPO_ROOT: REPO_ROOT,
        EXPECTED_SHARED_DEV_SHA: PARENT_MERGE_SHA,
        HARNESS_SHA: PARENT_CANDIDATE_SHA,
        WORKFLOW_SHA: PARENT_CANDIDATE_SHA,
        GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        GCP_REGION: "us-central1",
        OPS_CONSOLE_SERVICE: "drts-dev-ops-console-web",
        SHARED_DEV_AUTH_AVAILABLE: "true",
        SHARED_DEV_WIF_AUTH_OUTCOME: "success",
        SHARED_DEV_GCLOUD_SETUP_OUTCOME: "success",
        SHARED_DEV_CLOUD_RUN_BEFORE_OUTCOME: "success",
        SHARED_DEV_ID_TOKEN_OUTCOME: "success",
        SHARED_DEV_OPS_ID_TOKEN: "synthetic-wif-id-token-value",
        SHARED_DEV_BEFORE_SNAPSHOT_PATH: okBeforePath,
        SHARED_DEV_AFTER_SNAPSHOT_PATH: okAfterPath,
        SHARED_DEV_RECEIPT_PATH: okReceiptPath,
      },
      execGcloud: mockExecGcloud,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/map-provider-config")) {
          return new Response(
            JSON.stringify({
              provider: "fallback",
              enabled: false,
              browserKey: null,
              mapId: null,
              reasonCode: "provider_not_external",
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-drts-candidate-sha": PARENT_MERGE_SHA,
              },
            },
          );
        }
        if (url.endsWith("/callcenter")) {
          return new Response(
            '<script src="/_next/static/chunks/app/callcenter/page-a1b2.js"></script>',
            {
              status: 200,
              headers: {
                "content-type": "text/html",
                "x-drts-candidate-sha": PARENT_MERGE_SHA,
              },
            },
          );
        }
        if (url.endsWith("/page-a1b2.js")) {
          return new Response(
            'resolveOpsMapTileUrlTemplate({NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE:"/mock-map-tiles/{z}/{x}/{y}.svg",NODE_ENV:"production"})',
            {
              status: 200,
              headers: {
                "content-type": "application/javascript",
                "x-drts-candidate-sha": PARENT_MERGE_SHA,
              },
            },
          );
        }
        if (url.endsWith("/mock-map-tiles/labels.svg")) {
          return new Response("Not Found", {
            status: 404,
            headers: { "x-drts-candidate-sha": PARENT_MERGE_SHA },
          });
        }
        if (url.includes("/downloads/receipt/")) {
          return new Response(
            JSON.stringify({
              error: { code: "CONTROLLED_DOWNLOAD_LINK_INCOMPLETE" },
            }),
            {
              status: 400,
              headers: {
                "content-type": "application/json",
                "x-drts-candidate-sha": PARENT_MERGE_SHA,
              },
            },
          );
        }
        return new Response(ROOT_SVG_BODY, {
          status: 200,
          headers: {
            "content-type": "image/svg+xml",
            "x-drts-candidate-sha": PARENT_MERGE_SHA,
          },
        });
      },
    });
    expect(okRun.evaluation.status).toBe("passed_configured_mock");
    expect(okRun.evaluation.failClosed).toBe(false);
    expect(okRun.evaluation.sharedDevMockModeReady).toBe(true);
    expect(okRun.evaluation.parentTaskAcceptanceGranted).toBe(false);
    expect(okRun.evaluation.cloudRun.beforeAfterConsistent).toBe(true);
    expect(
      okRun.evaluation.probes.callcenterBrowserBuild
        ?.compiledMockTileTemplatePresent,
    ).toBe(true);
    expect(
      okRun.evaluation.probes.historicalMissingTiles.uniqueInventoryPassedCount,
    ).toBe(22);

    // 5. Split traffic during cloud_run_before (leaving ops_invoker_wif skipped)
    // must report failed_sha_or_probe_mismatch (not misclassified as WIF failure)
    const splitDir = makeTempDir("banqiao-split-traffic-");
    const splitBeforePath = join(splitDir, "cloud-run-before.json");
    const splitReceiptPath = join(splitDir, "shared-dev-readback-receipt.json");
    const splitBefore = await runSharedDevBeforePhase({
      env: {
        GITHUB_ACTIONS: "true",
        GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        GCP_REGION: "us-central1",
        OPS_CONSOLE_SERVICE: "drts-dev-ops-console-web",
        SHARED_DEV_BEFORE_SNAPSHOT_PATH: splitBeforePath,
      },
      execGcloud: () =>
        JSON.stringify({
          status: {
            url: OPS_URL,
            traffic: [
              { revisionName: "rev-old", percent: 50 },
              { revisionName: "rev-new", percent: 50 },
            ],
          },
        }),
    });
    expect(splitBefore.ok).toBe(false);
    const splitRun = await runSharedDevReadback({
      env: {
        GITHUB_ACTIONS: "true",
        PRODUCT_REPO_ROOT: REPO_ROOT,
        EXPECTED_SHARED_DEV_SHA: PARENT_MERGE_SHA,
        HARNESS_SHA: PARENT_CANDIDATE_SHA,
        WORKFLOW_SHA: PARENT_CANDIDATE_SHA,
        GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        GCP_REGION: "us-central1",
        OPS_CONSOLE_SERVICE: "drts-dev-ops-console-web",
        SHARED_DEV_AUTH_AVAILABLE: "true",
        SHARED_DEV_WIF_AUTH_OUTCOME: "success",
        SHARED_DEV_GCLOUD_SETUP_OUTCOME: "success",
        SHARED_DEV_CLOUD_RUN_BEFORE_OUTCOME: "failure",
        SHARED_DEV_ID_TOKEN_OUTCOME: "skipped",
        SHARED_DEV_BEFORE_SNAPSHOT_PATH: splitBeforePath,
        SHARED_DEV_RECEIPT_PATH: splitReceiptPath,
      },
    });
    expect(splitRun.evaluation.status).toBe("failed_sha_or_probe_mismatch");
    expect(splitRun.evaluation.missingPrerequisites).toContain(
      "shared_dev_cloud_run_before_readback_failed:traffic_not_single_100_percent_revision",
    );

    // 6. gcloud PERMISSION_DENIED produces blocked_missing_identity safe receipt
    const permDir = makeTempDir("banqiao-gcloud-perm-");
    const permBeforePath = join(permDir, "cloud-run-before.json");
    const permReceiptPath = join(permDir, "shared-dev-readback-receipt.json");
    const permBefore = await runSharedDevBeforePhase({
      env: {
        GITHUB_ACTIONS: "true",
        GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        GCP_REGION: "us-central1",
        OPS_CONSOLE_SERVICE: "drts-dev-ops-console-web",
        SHARED_DEV_BEFORE_SNAPSHOT_PATH: permBeforePath,
      },
      execGcloud: () => {
        throw new Error(
          "ERROR: (gcloud.run.services.describe) PERMISSION_DENIED: Permission 'run.services.get' denied",
        );
      },
    });
    expect(permBefore.ok).toBe(false);
    expect(permBefore.errorCode).toBe("gcloud_permission_denied");
    const permRun = await runSharedDevReadback({
      env: {
        GITHUB_ACTIONS: "true",
        PRODUCT_REPO_ROOT: REPO_ROOT,
        EXPECTED_SHARED_DEV_SHA: PARENT_MERGE_SHA,
        HARNESS_SHA: PARENT_CANDIDATE_SHA,
        WORKFLOW_SHA: PARENT_CANDIDATE_SHA,
        GCP_PROJECT_ID: "drts-dev-devcc-20260825",
        GCP_REGION: "us-central1",
        OPS_CONSOLE_SERVICE: "drts-dev-ops-console-web",
        SHARED_DEV_AUTH_AVAILABLE: "true",
        SHARED_DEV_WIF_AUTH_OUTCOME: "success",
        SHARED_DEV_GCLOUD_SETUP_OUTCOME: "success",
        SHARED_DEV_CLOUD_RUN_BEFORE_OUTCOME: "failure",
        SHARED_DEV_ID_TOKEN_OUTCOME: "skipped",
        SHARED_DEV_BEFORE_SNAPSHOT_PATH: permBeforePath,
        SHARED_DEV_RECEIPT_PATH: permReceiptPath,
      },
    });
    expect(permRun.evaluation.status).toBe("blocked_missing_identity");
    expect(permRun.evaluation.missingPrerequisites).toContain(
      "shared_dev_cloud_run_describe_permission_denied",
    );
  });

  it("enforces opt-in workflow_dispatch, no gcloud-heredoc stdin bug, immutable SHA/ancestry pinning, production mock build-arg, separate artifacts, and hosted-only execution guards", () => {
    const workflow = readFileSync(WORKFLOW_PATH, "utf8");
    const playwrightConfig = readFileSync(PLAYWRIGHT_CONFIG_PATH, "utf8");
    const acceptanceSpec = readFileSync(ACCEPTANCE_SPEC_PATH, "utf8");
    const sharedDevScript = readFileSync(SHARED_DEV_SCRIPT_PATH, "utf8");

    // Opt-in workflow_dispatch only (no push / pull_request trigger)
    expect(workflow).toMatch(/^on:\n {2}workflow_dispatch:/m);
    expect(workflow).not.toMatch(/^ {2}pull_request:/m);
    expect(workflow).not.toMatch(/^ {2}push:/m);

    // Must never pipe gcloud JSON into a heredoc python3 - <<'...' stdin collision
    expect(workflow).not.toContain("python3 - <<");
    expect(workflow).toContain("shared-dev-readback.ts --phase before");
    expect(workflow).toContain("shared-dev-readback.ts --phase probe");
    expect(workflow).toContain("continue-on-error: true");

    // Immutable SHA + #3397 ancestry + 1212 tile tree checks
    expect(workflow).toContain(`PARENT_MERGE_SHA: "${PARENT_MERGE_SHA}"`);
    expect(workflow).toContain(
      `EXPECTED_MOCK_TILE_TREE_SHA: "${EXPECTED_MOCK_TILE_TREE_SHA}"`,
    );
    expect(workflow).toContain(
      'git merge-base --is-ancestor "$PARENT_MERGE_SHA" "$PRODUCT_SHA"',
    );
    expect(workflow).toContain(
      `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE: ${EXPECTED_MOCK_TILE_URL_TEMPLATE}`,
    );
    expect(workflow).toContain("MAP_PROVIDER_MODE: mock");
    expect(workflow).toContain("NODE_ENV: production");

    // Separate jobs & separate artifacts for isolated browser vs Cloud Run readback
    expect(workflow).toContain("isolated-hosted-mock-tile-acceptance:");
    expect(workflow).toContain("shared-dev-cloud-run-readback:");
    expect(workflow).toContain(
      "bureau-banqiao-isolated-browser-evidence-${{ env.PRODUCT_SHA }}",
    );
    expect(workflow).toContain(
      "bureau-banqiao-shared-dev-readback-evidence-${{ env.EXPECTED_SHARED_DEV_SHA }}",
    );

    // Read-only Cloud Run access only — never deploys or modifies IAM/DNS/services
    expect(workflow).not.toContain("gcloud run deploy");
    expect(workflow).not.toContain("add-iam-policy-binding");
    expect(workflow).not.toContain("domain-mappings");
    expect(workflow).not.toContain("gcloud secrets versions access");

    // Scoped Playwright config uses *.acceptance.ts so root playwright.config.ts never grabs it
    expect(playwrightConfig).toContain("testMatch: /.*\\.acceptance\\.ts/");

    // Hosted-only guards prevent running on the worker VM
    expect(acceptanceSpec).toContain('process.env.GITHUB_ACTIONS !== "true"');
    expect(sharedDevScript).toContain('env.GITHUB_ACTIONS !== "true"');
  });

  it("avoids networkidle on SSE/auto-refresh Ops Console routes, refreshes driver heartbeat within 90s freshness window, and waits for pan center RSC commit", () => {
    const acceptanceSpec = readFileSync(ACCEPTANCE_SPEC_PATH, "utf8");

    // OpsShell opens persistent SSE (/control-plane-proxy/ops/dispatch-events) and
    // /dispatch + /callcenter run 5s auto-refresh, so networkidle never settles
    // (reproduced in hosted run 48001625599 job 147257883918).
    expect(acceptanceSpec.match(/networkidle/g) ?? []).toEqual([]);

    // Candidate location freshness window is 90s in RuntimeEligibilityEvaluator;
    // the harness must refresh the Banqiao driver heartbeat before/during /dispatch zoom+pan.
    expect(acceptanceSpec).toContain(
      "async function refreshBanqiaoDriverHeartbeat",
    );
    const refreshCalls =
      acceptanceSpec.match(/await refreshBanqiaoDriverHeartbeat\(/g) ?? [];
    expect(refreshCalls.length).toBeGreaterThanOrEqual(4);

    // Pan loop must explicitly wait for Next.js App Router RSC commit to update
    // data-ops-map-center-lat/lng before reading afterLat/afterLng & tiles.
    const panSectionStart = acceptanceSpec.indexOf(
      "// 4-direction pan via real UI controls at zoom 8 and zoom 16",
    );
    const resetSectionStart = acceptanceSpec.indexOf(
      "// Verify Reset Map UI link",
    );
    expect(panSectionStart).toBeGreaterThan(-1);
    expect(resetSectionStart).toBeGreaterThan(panSectionStart);
    const panSection = acceptanceSpec.slice(panSectionStart, resetSectionStart);
    const waitForUrlIdx = panSection.indexOf("page.waitForURL(");
    const centerPollIdx = panSection.search(/expect\s*\.poll\(/);
    const afterLatIdx = panSection.indexOf("const afterLat =");
    const waitForTilesIdx = panSection.indexOf("waitForMapTilesLoaded(");
    expect(waitForUrlIdx).toBeGreaterThan(-1);
    expect(centerPollIdx).toBeGreaterThan(waitForUrlIdx);
    expect(afterLatIdx).toBeGreaterThan(centerPollIdx);
    expect(waitForTilesIdx).toBeGreaterThan(afterLatIdx);
    expect(panSection).toContain("data-ops-map-center-lat");
    expect(panSection).toContain("data-ops-map-center-lng");
  });
});
