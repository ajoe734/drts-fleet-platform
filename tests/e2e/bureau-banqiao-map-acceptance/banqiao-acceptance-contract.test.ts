import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  BANQIAO_CASE,
  EXPECTED_CALLCENTER_VIEWPORT,
  EXPECTED_DISPATCH_VIEWPORT,
  EXPECTED_HISTORICAL_MISSING_COUNTS_BY_ZOOM,
  EXPECTED_HISTORICAL_MISSING_TOTAL,
  EXPECTED_MOCK_TILE_TREE_SHA,
  EXPECTED_MOCK_TILE_URL_TEMPLATE,
  EXPECTED_PACKAGED_TILE_COUNT,
  PARENT_CANDIDATE_SHA,
  PARENT_MERGE_SHA,
  PRODUCT_MAP_TRACKED_FILES,
  assertNoSensitiveData,
  collectTrackedProductFileHashes,
  evaluateSharedDevReadback,
  findSensitiveDataViolations,
  isValidCommitSha,
  isValidSchematicMapTileSvg,
  loadBanqiaoTileInventory,
} from "./banqiao-acceptance-contract";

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

describe("BUREAU-BANQIAO-HOSTED-MOCK-TILE-ACCEPTANCE-20261203 contract", () => {
  it("aligns Banqiao coordinates and 22 historically missing tiles with the original #3397 fixture and 1212 packaged tiles", () => {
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

    const hashes = collectTrackedProductFileHashes(REPO_ROOT);
    expect(Object.keys(hashes)).toEqual([...PRODUCT_MAP_TRACKED_FILES]);
    for (const relPath of PRODUCT_MAP_TRACKED_FILES) {
      expect(hashes[relPath]!.bytes).toBeGreaterThan(0);
      expect(hashes[relPath]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("validates SVG schematic tile bodies and blocks sensitive data from receipts", () => {
    const rootSvg = readFileSync(
      resolve(
        REPO_ROOT,
        "apps/ops-console-web/public/mock-map-tiles/0/0/0.svg",
      ),
      "utf8",
    );
    expect(isValidSchematicMapTileSvg("image/svg+xml", rootSvg)).toBe(true);
    expect(isValidSchematicMapTileSvg("text/html", rootSvg)).toBe(false);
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
  });

  it("evaluates shared-dev readback fail-closed when identity or mock tile configuration is missing", () => {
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
    }));

    const missingIdentity = evaluateSharedDevReadback({
      expectedProductSha: PARENT_MERGE_SHA,
      harnessSha: PARENT_CANDIDATE_SHA,
      workflowSha: PARENT_CANDIDATE_SHA,
      gcpProjectId: null,
      gcpRegion: null,
      serviceName: "drts-dev-ops-console-web",
      authAvailable: false,
      authMissingItems: ["secrets.DEV_WIF_PROVIDER"],
      serviceUrl: null,
      activeRevision: null,
      imageUri: null,
      servedCandidateSha: null,
      runtimeMapProviderMode: null,
      runtimeMapProviderTileTemplate: null,
      runtimeNextPublicMapTileUrlTemplate: null,
      mapProviderConfigProbe: null,
      historicalMissingTileProbes: [],
      negativeTileProbe: null,
      downloadRouteProbe: null,
    });
    expect(missingIdentity.status).toBe("blocked_missing_identity");
    expect(missingIdentity.failClosed).toBe(true);
    expect(missingIdentity.sharedDevMockModeReady).toBe(false);
    expect(missingIdentity.parentTaskAcceptanceGranted).toBe(false);
    expect(missingIdentity.missingPrerequisites).toContain(
      "shared_dev_missing_authorized_wif_or_cloud_run_identity",
    );

    const externalModeSharedDev = evaluateSharedDevReadback({
      expectedProductSha: PARENT_MERGE_SHA,
      harnessSha: PARENT_CANDIDATE_SHA,
      workflowSha: PARENT_CANDIDATE_SHA,
      gcpProjectId: "drts-dev-devcc-20260825",
      gcpRegion: "us-central1",
      serviceName: "drts-dev-ops-console-web",
      authAvailable: true,
      authMissingItems: [],
      serviceUrl: "https://drts-dev-ops-console-web-r6ykdme3wa-uc.a.run.app",
      activeRevision: "drts-dev-ops-console-web-00222-kz6",
      imageUri:
        "us-central1-docker.pkg.dev/drts-dev-devcc-20260825/drts/ops-console-web:example",
      servedCandidateSha: PARENT_MERGE_SHA,
      runtimeMapProviderMode: "external",
      runtimeMapProviderTileTemplate: null,
      runtimeNextPublicMapTileUrlTemplate: null,
      mapProviderConfigProbe: {
        status: 200,
        provider: "google",
        enabled: true,
        browserKeyPresent: true,
        reasonCode: null,
      },
      historicalMissingTileProbes: all22Ok,
      negativeTileProbe: { path: "/mock-map-tiles/labels.svg", status: 404 },
      downloadRouteProbe: {
        path: "/downloads/receipt/banqiao-shared-dev-probe",
        status: 400,
        errorCode: "CONTROLLED_DOWNLOAD_LINK_INCOMPLETE",
      },
    });
    expect(externalModeSharedDev.status).toBe("blocked_missing_mock_config");
    expect(externalModeSharedDev.failClosed).toBe(true);
    expect(externalModeSharedDev.sharedDevMockModeReady).toBe(false);
    expect(externalModeSharedDev.parentTaskAcceptanceGranted).toBe(false);
    expect(
      externalModeSharedDev.probes.historicalMissingTiles.passedSvg200Count,
    ).toBe(22);
    expect(externalModeSharedDev.missingPrerequisites).toEqual(
      expect.arrayContaining([
        "shared_dev_runtime_map_provider_mode_is_external_not_mock",
        "shared_dev_missing_mock_tile_url_template_config_for_production_callcenter_client_bundle",
        "shared_dev_map_provider_config_is_google_not_fallback",
      ]),
    );
    expect(() => assertNoSensitiveData(externalModeSharedDev)).not.toThrow();

    const configuredMockSharedDev = evaluateSharedDevReadback({
      expectedProductSha: PARENT_MERGE_SHA,
      harnessSha: PARENT_CANDIDATE_SHA,
      workflowSha: PARENT_CANDIDATE_SHA,
      gcpProjectId: "drts-dev-devcc-20260825",
      gcpRegion: "us-central1",
      serviceName: "drts-dev-ops-console-web",
      authAvailable: true,
      authMissingItems: [],
      serviceUrl: "https://drts-dev-ops-console-web-r6ykdme3wa-uc.a.run.app",
      activeRevision: "drts-dev-ops-console-web-00223-mock",
      imageUri:
        "us-central1-docker.pkg.dev/drts-dev-devcc-20260825/drts/ops-console-web:example",
      servedCandidateSha: PARENT_MERGE_SHA,
      runtimeMapProviderMode: "mock",
      runtimeMapProviderTileTemplate: null,
      runtimeNextPublicMapTileUrlTemplate: EXPECTED_MOCK_TILE_URL_TEMPLATE,
      mapProviderConfigProbe: {
        status: 200,
        provider: "fallback",
        enabled: false,
        browserKeyPresent: false,
        reasonCode: "provider_not_external",
      },
      historicalMissingTileProbes: all22Ok,
      negativeTileProbe: { path: "/mock-map-tiles/labels.svg", status: 404 },
      downloadRouteProbe: {
        path: "/downloads/receipt/banqiao-shared-dev-probe",
        status: 400,
        errorCode: "CONTROLLED_DOWNLOAD_LINK_INCOMPLETE",
      },
    });
    expect(configuredMockSharedDev.status).toBe("passed_configured_mock");
    expect(configuredMockSharedDev.failClosed).toBe(false);
    expect(configuredMockSharedDev.sharedDevMockModeReady).toBe(true);
    expect(configuredMockSharedDev.parentTaskAcceptanceGranted).toBe(false);
  });

  it("enforces opt-in workflow_dispatch, immutable SHA/ancestry pinning, production mock build-arg, separate artifacts, and hosted-only execution guards", () => {
    const workflow = readFileSync(WORKFLOW_PATH, "utf8");
    const playwrightConfig = readFileSync(PLAYWRIGHT_CONFIG_PATH, "utf8");
    const acceptanceSpec = readFileSync(ACCEPTANCE_SPEC_PATH, "utf8");
    const sharedDevScript = readFileSync(SHARED_DEV_SCRIPT_PATH, "utf8");

    // Opt-in workflow_dispatch only (no push / pull_request trigger)
    expect(workflow).toMatch(/^on:\n {2}workflow_dispatch:/m);
    expect(workflow).not.toMatch(/^ {2}pull_request:/m);
    expect(workflow).not.toMatch(/^ {2}push:/m);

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
    expect(sharedDevScript).toContain('process.env.GITHUB_ACTIONS !== "true"');
  });
});
