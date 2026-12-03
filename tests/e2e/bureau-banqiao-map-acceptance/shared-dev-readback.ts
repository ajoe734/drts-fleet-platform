import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  assertNoSensitiveData,
  evaluateSharedDevReadback,
  isValidCommitSha,
  isValidSchematicMapTileSvg,
  loadBanqiaoTileInventory,
  sha256Hex,
  type SharedDevReadbackInput,
  type SharedDevTileProbeResult,
} from "./banqiao-acceptance-contract";

async function fetchWithIdToken(
  url: string,
  idToken: string,
): Promise<{
  status: number;
  contentType: string | null;
  candidateShaHeader: string | null;
  body: string;
}> {
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${idToken}`,
      "cache-control": "no-store",
    },
  });
  const body = await response.text();
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    candidateShaHeader: response.headers.get("x-drts-candidate-sha"),
    body,
  };
}

async function main(): Promise<void> {
  if (process.env.GITHUB_ACTIONS !== "true") {
    throw new Error(
      "Shared-dev Cloud Run readback is GitHub-hosted only and must never run on the worker VM.",
    );
  }

  const expectedProductSha = (
    process.env.EXPECTED_SHARED_DEV_SHA ||
    process.env.PRODUCT_SHA ||
    process.env.GITHUB_SHA ||
    ""
  ).trim();
  const harnessSha = (
    process.env.HARNESS_SHA ||
    process.env.GITHUB_SHA ||
    ""
  ).trim();
  const workflowSha = (
    process.env.WORKFLOW_SHA ||
    process.env.GITHUB_SHA ||
    ""
  ).trim();

  if (!isValidCommitSha(expectedProductSha)) {
    throw new Error(
      `EXPECTED_SHARED_DEV_SHA must be a 40-char lowercase SHA, got: ${expectedProductSha}`,
    );
  }
  if (!isValidCommitSha(harnessSha)) {
    throw new Error(
      `HARNESS_SHA must be a 40-char lowercase SHA, got: ${harnessSha}`,
    );
  }

  const productRepoRoot = resolve(
    process.env.PRODUCT_REPO_ROOT || process.cwd(),
  );
  const receiptPath = resolve(
    process.env.SHARED_DEV_RECEIPT_PATH ||
      ".artifacts/bureau-banqiao-shared-dev-readback/shared-dev-readback-receipt.json",
  );
  await mkdir(dirname(receiptPath), { recursive: true });

  const authAvailable = process.env.SHARED_DEV_AUTH_AVAILABLE === "true";
  const authMissingItems = (process.env.SHARED_DEV_AUTH_MISSING || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const serviceUrl =
    (process.env.SHARED_DEV_OPS_URL || "").trim().replace(/\/$/, "") || null;
  const idToken = (process.env.SHARED_DEV_OPS_ID_TOKEN || "").trim();

  const effectiveAuthAvailable =
    authAvailable && Boolean(serviceUrl) && Boolean(idToken);
  if (authAvailable && !serviceUrl) {
    authMissingItems.push("SHARED_DEV_OPS_URL");
  }
  if (authAvailable && !idToken) {
    authMissingItems.push("SHARED_DEV_OPS_ID_TOKEN");
  }

  let servedCandidateSha: string | null = null;
  let mapProviderConfigProbe: SharedDevReadbackInput["mapProviderConfigProbe"] =
    null;
  const historicalMissingTileProbes: SharedDevTileProbeResult[] = [];
  let negativeTileProbe: SharedDevReadbackInput["negativeTileProbe"] = null;
  let downloadRouteProbe: SharedDevReadbackInput["downloadRouteProbe"] = null;

  if (effectiveAuthAvailable && serviceUrl) {
    const configResult = await fetchWithIdToken(
      `${serviceUrl}/api/map-provider-config`,
      idToken,
    );
    servedCandidateSha = configResult.candidateShaHeader;
    let parsedConfig: Record<string, unknown> | null = null;
    try {
      parsedConfig = JSON.parse(configResult.body) as Record<string, unknown>;
    } catch {
      parsedConfig = null;
    }
    mapProviderConfigProbe = {
      status: configResult.status,
      provider:
        typeof parsedConfig?.provider === "string"
          ? parsedConfig.provider
          : null,
      enabled:
        typeof parsedConfig?.enabled === "boolean"
          ? parsedConfig.enabled
          : null,
      // Never persist browserKey string in any receipt or log.
      browserKeyPresent: parsedConfig
        ? typeof parsedConfig.browserKey === "string" &&
          parsedConfig.browserKey.trim().length > 0
        : null,
      reasonCode:
        typeof parsedConfig?.reasonCode === "string"
          ? parsedConfig.reasonCode
          : null,
    };

    const inventory = loadBanqiaoTileInventory(productRepoRoot);
    for (const tile of inventory.missingTiles) {
      const tileResult = await fetchWithIdToken(
        `${serviceUrl}${tile.path}`,
        idToken,
      );
      if (!servedCandidateSha && tileResult.candidateShaHeader) {
        servedCandidateSha = tileResult.candidateShaHeader;
      }
      const validSvg =
        tileResult.status === 200 &&
        isValidSchematicMapTileSvg(tileResult.contentType, tileResult.body);
      historicalMissingTileProbes.push({
        path: tile.path,
        zoom: tile.zoom,
        x: tile.x,
        y: tile.y,
        status: tileResult.status,
        contentType: tileResult.contentType,
        validSvg,
        bodySha256: validSvg ? sha256Hex(tileResult.body) : null,
        candidateShaHeader: tileResult.candidateShaHeader,
      });
    }

    const negPath = "/mock-map-tiles/labels.svg";
    const negResult = await fetchWithIdToken(
      `${serviceUrl}${negPath}`,
      idToken,
    );
    negativeTileProbe = {
      path: negPath,
      status: negResult.status,
    };

    const downloadPath =
      "/downloads/receipt/banqiao-shared-dev-probe?token=synthetic-signature&lang=zh-TW";
    const downloadResult = await fetchWithIdToken(
      `${serviceUrl}${downloadPath}`,
      idToken,
    );
    let downloadErrorCode: string | null = null;
    try {
      const parsed = JSON.parse(downloadResult.body) as {
        error?: { code?: string };
      };
      downloadErrorCode =
        typeof parsed.error?.code === "string" ? parsed.error.code : null;
    } catch {
      downloadErrorCode = null;
    }
    downloadRouteProbe = {
      path: "/downloads/receipt/banqiao-shared-dev-probe",
      status: downloadResult.status,
      errorCode: downloadErrorCode,
    };
  }

  const evaluation = evaluateSharedDevReadback({
    expectedProductSha,
    harnessSha,
    workflowSha,
    gcpProjectId: (process.env.GCP_PROJECT_ID || "").trim() || null,
    gcpRegion: (process.env.GCP_REGION || "").trim() || null,
    serviceName: (process.env.OPS_CONSOLE_SERVICE || "").trim() || null,
    authAvailable: effectiveAuthAvailable,
    authMissingItems,
    serviceUrl,
    activeRevision:
      (process.env.SHARED_DEV_ACTIVE_REVISION || "").trim() || null,
    imageUri: (process.env.SHARED_DEV_IMAGE_URI || "").trim() || null,
    servedCandidateSha,
    runtimeMapProviderMode:
      (process.env.SHARED_DEV_RUNTIME_MAP_PROVIDER_MODE || "").trim() || null,
    runtimeMapProviderTileTemplate:
      (
        process.env.SHARED_DEV_RUNTIME_MAP_PROVIDER_TILE_TEMPLATE || ""
      ).trim() || null,
    runtimeNextPublicMapTileUrlTemplate:
      (
        process.env.SHARED_DEV_RUNTIME_NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE || ""
      ).trim() || null,
    mapProviderConfigProbe,
    historicalMissingTileProbes,
    negativeTileProbe,
    downloadRouteProbe,
  });

  const receipt = {
    generatedAt: new Date().toISOString(),
    ...evaluation,
  };
  assertNoSensitiveData(receipt);
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");

  console.log(
    JSON.stringify(
      {
        status: evaluation.status,
        failClosed: evaluation.failClosed,
        sharedDevMockModeReady: evaluation.sharedDevMockModeReady,
        servedCandidateSha: evaluation.provenance.servedCandidateSha,
        historicalMissingPassed: `${evaluation.probes.historicalMissingTiles.passedSvg200Count}/${evaluation.probes.historicalMissingTiles.expectedCount}`,
        missingPrerequisites: evaluation.missingPrerequisites,
      },
      null,
      2,
    ),
  );

  if (evaluation.failClosed) {
    console.error(`::error::${evaluation.summary}`);
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
