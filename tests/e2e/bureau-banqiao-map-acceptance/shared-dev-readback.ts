import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  assertNoSensitiveData,
  buildCloudRunRevisionSnapshot,
  evaluateSharedDevReadback,
  extractCallcenterPageChunkPaths,
  inspectCallcenterBrowserBundleForMockTileTemplate,
  isValidCommitSha,
  isValidSchematicMapTileSvg,
  loadBanqiaoTileInventory,
  parseCloudRunServiceTraffic,
  sanitizeReceiptErrorMessage,
  sha256Hex,
  type CallcenterBrowserBuildProbe,
  type CloudRunRevisionSnapshot,
  type SharedDevReadbackEvaluation,
  type SharedDevReadbackInput,
  type SharedDevTileProbeResult,
} from "./banqiao-acceptance-contract";

export interface SafeHttpProbeResponse {
  status: number;
  contentType: string | null;
  candidateShaHeader: string | null;
  body: string;
  networkError: string | null;
}

export type GcloudDescribeRunner = (
  kind: "services" | "revisions",
  resourceName: string,
  gcpProjectId: string,
  gcpRegion: string,
) => string;

export type FetchLike = typeof fetch;

const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_GCLOUD_TIMEOUT_MS = 60_000;

export function defaultExecGcloudDescribe(
  kind: "services" | "revisions",
  resourceName: string,
  gcpProjectId: string,
  gcpRegion: string,
): string {
  return execFileSync(
    "gcloud",
    [
      "run",
      kind,
      "describe",
      resourceName,
      "--region",
      gcpRegion,
      "--project",
      gcpProjectId,
      "--format=json",
    ],
    {
      encoding: "utf8",
      timeout: DEFAULT_GCLOUD_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

export function classifyGcloudError(error: unknown): {
  errorCode: string;
  errorMessage: string;
} {
  const errObj =
    error && typeof error === "object"
      ? (error as { stderr?: Buffer | string; message?: string; code?: string })
      : null;
  const stderrText =
    typeof errObj?.stderr === "string"
      ? errObj.stderr
      : Buffer.isBuffer(errObj?.stderr)
        ? errObj.stderr.toString("utf8")
        : "";
  const combined = `${errObj?.message ?? String(error ?? "")} ${stderrText}`;
  const lower = combined.toLowerCase();

  let errorCode = "gcloud_command_failed";
  if (
    lower.includes("permission_denied") ||
    lower.includes("permission denied") ||
    lower.includes("does not have permission") ||
    lower.includes("not authorized") ||
    lower.includes("unauthenticated")
  ) {
    errorCode = "gcloud_permission_denied";
  } else if (
    lower.includes("not found") ||
    lower.includes("cannot find service")
  ) {
    errorCode = "gcloud_resource_not_found";
  } else if (errObj?.code === "ETIMEDOUT" || lower.includes("timed out")) {
    errorCode = "gcloud_timeout";
  } else if (error instanceof SyntaxError) {
    errorCode = "gcloud_invalid_json";
  }

  return {
    errorCode,
    errorMessage: sanitizeReceiptErrorMessage(stderrText || combined),
  };
}

export function captureCloudRunRevisionSnapshot(params: {
  phase: "before" | "after";
  gcpProjectId: string;
  gcpRegion: string;
  serviceName: string;
  execGcloud?: GcloudDescribeRunner | undefined;
}): CloudRunRevisionSnapshot {
  const execGcloud = params.execGcloud ?? defaultExecGcloudDescribe;
  const capturedAt = new Date().toISOString();

  let serviceJson: unknown;
  try {
    const rawService = execGcloud(
      "services",
      params.serviceName,
      params.gcpProjectId,
      params.gcpRegion,
    );
    serviceJson = JSON.parse(rawService);
  } catch (error) {
    const classified = classifyGcloudError(error);
    return buildCloudRunRevisionSnapshot({
      phase: params.phase,
      capturedAt,
      gcpProjectId: params.gcpProjectId,
      gcpRegion: params.gcpRegion,
      expectedServiceName: params.serviceName,
      serviceJson: {},
      revisionJson: null,
      errorCode: classified.errorCode,
      errorMessage: classified.errorMessage,
    });
  }

  const trafficInfo = parseCloudRunServiceTraffic(
    serviceJson,
    params.serviceName,
  );
  if (
    !trafficInfo.serviceUrlValid ||
    !trafficInfo.single100PercentTraffic ||
    !trafficInfo.servingRevision
  ) {
    return buildCloudRunRevisionSnapshot({
      phase: params.phase,
      capturedAt,
      gcpProjectId: params.gcpProjectId,
      gcpRegion: params.gcpRegion,
      expectedServiceName: params.serviceName,
      serviceJson,
      revisionJson: null,
    });
  }

  let revisionJson: unknown;
  try {
    const rawRevision = execGcloud(
      "revisions",
      trafficInfo.servingRevision,
      params.gcpProjectId,
      params.gcpRegion,
    );
    revisionJson = JSON.parse(rawRevision);
  } catch (error) {
    const classified = classifyGcloudError(error);
    return buildCloudRunRevisionSnapshot({
      phase: params.phase,
      capturedAt,
      gcpProjectId: params.gcpProjectId,
      gcpRegion: params.gcpRegion,
      expectedServiceName: params.serviceName,
      serviceJson,
      revisionJson: null,
      errorCode: classified.errorCode,
      errorMessage: classified.errorMessage,
    });
  }

  return buildCloudRunRevisionSnapshot({
    phase: params.phase,
    capturedAt,
    gcpProjectId: params.gcpProjectId,
    gcpRegion: params.gcpRegion,
    expectedServiceName: params.serviceName,
    serviceJson,
    revisionJson,
  });
}

export async function safeFetchWithIdToken(
  url: string,
  idToken: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
): Promise<SafeHttpProbeResponse> {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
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
      networkError: null,
    };
  } catch (error) {
    return {
      status: 0,
      contentType: null,
      candidateShaHeader: null,
      body: "",
      networkError: sanitizeReceiptErrorMessage(error),
    };
  }
}

async function readSnapshotIfExists(
  filePath: string,
): Promise<CloudRunRevisionSnapshot | null> {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as CloudRunRevisionSnapshot;
  } catch (error) {
    return {
      phase: "before",
      capturedAt: new Date().toISOString(),
      ok: false,
      errorCode: "before_snapshot_unreadable",
      errorMessage: sanitizeReceiptErrorMessage(error),
      gcpProjectId: null,
      gcpRegion: null,
      serviceName: null,
      serviceUrl: null,
      serviceUrlValid: false,
      latestReadyRevisionName: null,
      latestCreatedRevisionName: null,
      trafficEntries: [],
      servingRevision: null,
      servingTrafficPercent: null,
      single100PercentTraffic: false,
      servingMatchesLatestReady: false,
      imageUri: null,
      revisionCandidateSha: null,
      runtimeMapProviderMode: null,
      runtimeMapProviderTileTemplate: null,
      runtimeNextPublicMapTileUrlTemplate: null,
    };
  }
}

export interface RunSharedDevReadbackOptions {
  env?: NodeJS.ProcessEnv;
  execGcloud?: GcloudDescribeRunner;
  fetchImpl?: FetchLike;
}

export async function runSharedDevBeforePhase(
  options: RunSharedDevReadbackOptions = {},
): Promise<CloudRunRevisionSnapshot> {
  const env = options.env ?? process.env;
  if (env.GITHUB_ACTIONS !== "true") {
    throw new Error(
      "Shared-dev Cloud Run readback is GitHub-hosted only and must never run on the worker VM.",
    );
  }

  const gcpProjectId = (env.GCP_PROJECT_ID || "").trim();
  const gcpRegion = (env.GCP_REGION || "").trim();
  const serviceName = (
    env.OPS_CONSOLE_SERVICE || "drts-dev-ops-console-web"
  ).trim();
  const beforeSnapshotPath = resolve(
    env.SHARED_DEV_BEFORE_SNAPSHOT_PATH ||
      ".artifacts/bureau-banqiao-shared-dev-readback/cloud-run-before.json",
  );
  await mkdir(dirname(beforeSnapshotPath), { recursive: true });

  const snapshot = captureCloudRunRevisionSnapshot({
    phase: "before",
    gcpProjectId,
    gcpRegion,
    serviceName,
    execGcloud: options.execGcloud,
  });

  assertNoSensitiveData(snapshot);
  await writeFile(
    beforeSnapshotPath,
    `${JSON.stringify(snapshot, null, 2)}\n`,
    "utf8",
  );

  if (env.GITHUB_OUTPUT) {
    const safeUrl =
      snapshot.serviceUrlValid && snapshot.serviceUrl
        ? snapshot.serviceUrl
        : "";
    const safeRevision = snapshot.servingRevision ?? "";
    await appendFile(
      env.GITHUB_OUTPUT,
      `ops_console_url=${safeUrl}\nserving_revision=${safeRevision}\n`,
      "utf8",
    );
  }

  return snapshot;
}

export async function runSharedDevReadback(
  options: RunSharedDevReadbackOptions = {},
): Promise<{
  receiptPath: string;
  evaluation: SharedDevReadbackEvaluation;
}> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const execGcloud = options.execGcloud ?? defaultExecGcloudDescribe;

  if (env.GITHUB_ACTIONS !== "true") {
    throw new Error(
      "Shared-dev Cloud Run readback is GitHub-hosted only and must never run on the worker VM.",
    );
  }

  const expectedProductSha = (
    env.EXPECTED_SHARED_DEV_SHA ||
    env.PRODUCT_SHA ||
    env.GITHUB_SHA ||
    ""
  ).trim();
  const harnessSha = (env.HARNESS_SHA || env.GITHUB_SHA || "").trim();
  const workflowSha = (env.WORKFLOW_SHA || env.GITHUB_SHA || "").trim();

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

  const productRepoRoot = resolve(env.PRODUCT_REPO_ROOT || process.cwd());
  const receiptPath = resolve(
    env.SHARED_DEV_RECEIPT_PATH ||
      ".artifacts/bureau-banqiao-shared-dev-readback/shared-dev-readback-receipt.json",
  );
  const beforeSnapshotPath = resolve(
    env.SHARED_DEV_BEFORE_SNAPSHOT_PATH ||
      resolve(dirname(receiptPath), "cloud-run-before.json"),
  );
  const afterSnapshotPath = resolve(
    env.SHARED_DEV_AFTER_SNAPSHOT_PATH ||
      resolve(dirname(receiptPath), "cloud-run-after.json"),
  );
  await mkdir(dirname(receiptPath), { recursive: true });

  const gcpProjectId = (env.GCP_PROJECT_ID || "").trim() || null;
  const gcpRegion = (env.GCP_REGION || "").trim() || null;
  const serviceName = (env.OPS_CONSOLE_SERVICE || "").trim() || null;
  const authAvailable = env.SHARED_DEV_AUTH_AVAILABLE === "true";
  const authMissingItems = (env.SHARED_DEV_AUTH_MISSING || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const wifAuthOutcome = (env.SHARED_DEV_WIF_AUTH_OUTCOME || "").trim();
  const gcloudSetupOutcome = (env.SHARED_DEV_GCLOUD_SETUP_OUTCOME || "").trim();
  const cloudRunBeforeOutcome = (
    env.SHARED_DEV_CLOUD_RUN_BEFORE_OUTCOME || ""
  ).trim();
  const idTokenOutcome = (env.SHARED_DEV_ID_TOKEN_OUTCOME || "").trim();
  const idToken = (env.SHARED_DEV_OPS_ID_TOKEN || "").trim();

  let cloudRunBefore = await readSnapshotIfExists(beforeSnapshotPath);
  if (!cloudRunBefore && authAvailable && gcloudSetupOutcome === "failure") {
    cloudRunBefore = {
      phase: "before",
      capturedAt: new Date().toISOString(),
      ok: false,
      errorCode: "setup_gcloud_failed",
      errorMessage: `setup-gcloud step outcome: ${gcloudSetupOutcome}`,
      gcpProjectId,
      gcpRegion,
      serviceName,
      serviceUrl: null,
      serviceUrlValid: false,
      latestReadyRevisionName: null,
      latestCreatedRevisionName: null,
      trafficEntries: [],
      servingRevision: null,
      servingTrafficPercent: null,
      single100PercentTraffic: false,
      servingMatchesLatestReady: false,
      imageUri: null,
      revisionCandidateSha: null,
      runtimeMapProviderMode: null,
      runtimeMapProviderTileTemplate: null,
      runtimeNextPublicMapTileUrlTemplate: null,
    };
  } else if (
    !cloudRunBefore &&
    authAvailable &&
    cloudRunBeforeOutcome === "failure"
  ) {
    cloudRunBefore = {
      phase: "before",
      capturedAt: new Date().toISOString(),
      ok: false,
      errorCode: "cloud_run_before_step_failed",
      errorMessage: "cloud_run_before step failed without writing snapshot",
      gcpProjectId,
      gcpRegion,
      serviceName,
      serviceUrl: null,
      serviceUrlValid: false,
      latestReadyRevisionName: null,
      latestCreatedRevisionName: null,
      trafficEntries: [],
      servingRevision: null,
      servingTrafficPercent: null,
      single100PercentTraffic: false,
      servingMatchesLatestReady: false,
      imageUri: null,
      revisionCandidateSha: null,
      runtimeMapProviderMode: null,
      runtimeMapProviderTileTemplate: null,
      runtimeNextPublicMapTileUrlTemplate: null,
    };
  }

  let wifFailureReason: string | null = null;
  if (authAvailable) {
    if (wifAuthOutcome && wifAuthOutcome !== "success") {
      wifFailureReason = `gcp_wif_auth_outcome_${wifAuthOutcome}`;
    } else if (idTokenOutcome === "failure") {
      wifFailureReason = "ops_invoker_wif_id_token_outcome_failure";
    } else if (
      cloudRunBefore?.ok &&
      cloudRunBefore.serviceUrlValid &&
      idTokenOutcome &&
      idTokenOutcome !== "success"
    ) {
      wifFailureReason = `ops_invoker_wif_id_token_outcome_${idTokenOutcome}`;
    } else if (
      cloudRunBefore?.ok &&
      cloudRunBefore.serviceUrlValid &&
      !idToken
    ) {
      wifFailureReason = "ops_invoker_wif_id_token_empty";
    }
  }

  const serviceUrl =
    cloudRunBefore?.serviceUrl ??
    ((env.SHARED_DEV_OPS_URL || "").trim().replace(/\/$/, "") || null);

  let servedCandidateSha: string | null = null;
  let mapProviderConfigProbe: SharedDevReadbackInput["mapProviderConfigProbe"] =
    null;
  let callcenterBrowserBuildProbe: CallcenterBrowserBuildProbe | null = null;
  const historicalMissingTileProbes: SharedDevTileProbeResult[] = [];
  let negativeTileProbe: SharedDevReadbackInput["negativeTileProbe"] = null;
  let downloadRouteProbe: SharedDevReadbackInput["downloadRouteProbe"] = null;
  let cloudRunAfter: CloudRunRevisionSnapshot | null = null;

  const inventory = loadBanqiaoTileInventory(productRepoRoot);
  const canProbeHttp =
    authAvailable &&
    !wifFailureReason &&
    Boolean(cloudRunBefore?.ok) &&
    Boolean(serviceUrl) &&
    Boolean(idToken);

  if (canProbeHttp && serviceUrl) {
    // 1. /api/map-provider-config (must be real HTTP 200 + matching x-drts-candidate-sha)
    const configResult = await safeFetchWithIdToken(
      `${serviceUrl}/api/map-provider-config`,
      idToken,
      fetchImpl,
    );
    servedCandidateSha = configResult.candidateShaHeader;
    let parsedConfig: Record<string, unknown> | null = null;
    if (!configResult.networkError && configResult.body) {
      try {
        parsedConfig = JSON.parse(configResult.body) as Record<string, unknown>;
      } catch {
        parsedConfig = null;
      }
    }
    mapProviderConfigProbe = {
      status: configResult.status,
      candidateShaHeader: configResult.candidateShaHeader,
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
      networkError: configResult.networkError,
    };

    // 2. Callcenter browser build bundle probe (runtime env vars NEVER prove browser build)
    const callcenterPageResult = await safeFetchWithIdToken(
      `${serviceUrl}/callcenter`,
      idToken,
      fetchImpl,
    );
    if (callcenterPageResult.networkError) {
      callcenterBrowserBuildProbe = {
        pagePath: "/callcenter",
        pageStatus: callcenterPageResult.status,
        pageCandidateShaHeader: callcenterPageResult.candidateShaHeader,
        chunkPath: null,
        chunkStatus: null,
        chunkCandidateShaHeader: null,
        chunkSha256: null,
        compiledMockTileTemplatePresent: false,
        networkError: callcenterPageResult.networkError,
      };
    } else if (callcenterPageResult.status !== 200) {
      callcenterBrowserBuildProbe = {
        pagePath: "/callcenter",
        pageStatus: callcenterPageResult.status,
        pageCandidateShaHeader: callcenterPageResult.candidateShaHeader,
        chunkPath: null,
        chunkStatus: null,
        chunkCandidateShaHeader: null,
        chunkSha256: null,
        compiledMockTileTemplatePresent: false,
        networkError: null,
      };
    } else {
      const chunkPaths = extractCallcenterPageChunkPaths(
        callcenterPageResult.body,
      );
      let chosenChunkPath: string | null = chunkPaths[0] ?? null;
      let chosenChunkStatus: number | null = null;
      let chosenChunkShaHeader: string | null = null;
      let chosenChunkBodySha256: string | null = null;
      let compiledPresent = false;
      let chunkNetworkError: string | null = null;

      for (const candidatePath of chunkPaths) {
        const chunkResult = await safeFetchWithIdToken(
          `${serviceUrl}${candidatePath}`,
          idToken,
          fetchImpl,
        );
        chosenChunkPath = candidatePath;
        chosenChunkStatus = chunkResult.status;
        chosenChunkShaHeader = chunkResult.candidateShaHeader;
        chunkNetworkError = chunkResult.networkError;
        chosenChunkBodySha256 =
          !chunkResult.networkError && chunkResult.status === 200
            ? sha256Hex(chunkResult.body)
            : null;
        if (
          !chunkResult.networkError &&
          chunkResult.status === 200 &&
          inspectCallcenterBrowserBundleForMockTileTemplate(chunkResult.body)
        ) {
          compiledPresent = true;
          break;
        }
        if (chunkResult.networkError || chunkResult.status !== 200) {
          break;
        }
      }

      callcenterBrowserBuildProbe = {
        pagePath: "/callcenter",
        pageStatus: callcenterPageResult.status,
        pageCandidateShaHeader: callcenterPageResult.candidateShaHeader,
        chunkPath: chosenChunkPath,
        chunkStatus: chosenChunkStatus,
        chunkCandidateShaHeader: chosenChunkShaHeader,
        chunkSha256: chosenChunkBodySha256,
        compiledMockTileTemplatePresent: compiledPresent,
        networkError: chunkNetworkError,
      };
    }

    // 3. All 22 unique historically missing Banqiao tile coordinates
    for (const tile of inventory.missingTiles) {
      const tileResult = await safeFetchWithIdToken(
        `${serviceUrl}${tile.path}`,
        idToken,
        fetchImpl,
      );
      const validSvg =
        !tileResult.networkError &&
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
        networkError: tileResult.networkError,
      });
    }

    // 4. Negative non-coordinate tile boundary
    const negPath = "/mock-map-tiles/labels.svg";
    const negResult = await safeFetchWithIdToken(
      `${serviceUrl}${negPath}`,
      idToken,
      fetchImpl,
    );
    negativeTileProbe = {
      path: negPath,
      status: negResult.status,
      candidateShaHeader: negResult.candidateShaHeader,
      networkError: negResult.networkError,
    };

    // 5. Original /downloads/:kind/:subjectId rewrite preservation
    const downloadPath =
      "/downloads/receipt/banqiao-shared-dev-probe?token=synthetic-signature&lang=zh-TW";
    const downloadResult = await safeFetchWithIdToken(
      `${serviceUrl}${downloadPath}`,
      idToken,
      fetchImpl,
    );
    let downloadErrorCode: string | null = null;
    if (!downloadResult.networkError && downloadResult.body) {
      try {
        const parsed = JSON.parse(downloadResult.body) as {
          error?: { code?: string };
        };
        downloadErrorCode =
          typeof parsed.error?.code === "string" ? parsed.error.code : null;
      } catch {
        downloadErrorCode = null;
      }
    }
    downloadRouteProbe = {
      path: "/downloads/receipt/banqiao-shared-dev-probe",
      status: downloadResult.status,
      errorCode: downloadErrorCode,
      candidateShaHeader: downloadResult.candidateShaHeader,
      networkError: downloadResult.networkError,
    };

    // 6. After-probes Cloud Run service + 100%-traffic serving revision consistency readback
    if (gcpProjectId && gcpRegion && serviceName) {
      cloudRunAfter = captureCloudRunRevisionSnapshot({
        phase: "after",
        gcpProjectId,
        gcpRegion,
        serviceName,
        execGcloud,
      });
      assertNoSensitiveData(cloudRunAfter);
      await writeFile(
        afterSnapshotPath,
        `${JSON.stringify(cloudRunAfter, null, 2)}\n`,
        "utf8",
      );
    }
  }

  const evaluation = evaluateSharedDevReadback({
    expectedProductSha,
    harnessSha,
    workflowSha,
    gcpProjectId,
    gcpRegion,
    serviceName,
    authAvailable,
    authMissingItems,
    wifFailureReason,
    serviceUrl,
    activeRevision: cloudRunBefore?.servingRevision ?? null,
    imageUri: cloudRunBefore?.imageUri ?? null,
    servedCandidateSha,
    runtimeMapProviderMode: cloudRunBefore?.runtimeMapProviderMode ?? null,
    runtimeMapProviderTileTemplate:
      cloudRunBefore?.runtimeMapProviderTileTemplate ?? null,
    runtimeNextPublicMapTileUrlTemplate:
      cloudRunBefore?.runtimeNextPublicMapTileUrlTemplate ?? null,
    cloudRunBefore,
    cloudRunAfter,
    expectedHistoricalMissingPaths: inventory.missingTiles.map(
      (tile) => tile.path,
    ),
    expectedRootTileSha256: inventory.rootTileSha256,
    mapProviderConfigProbe,
    callcenterBrowserBuildProbe,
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

  return { receiptPath, evaluation };
}

async function main(): Promise<void> {
  const phaseIndex = process.argv.indexOf("--phase");
  const phase =
    phaseIndex >= 0 && process.argv[phaseIndex + 1]
      ? process.argv[phaseIndex + 1]
      : "probe";

  if (phase === "before") {
    const snapshot = await runSharedDevBeforePhase();
    console.log(
      JSON.stringify(
        {
          phase: snapshot.phase,
          ok: snapshot.ok,
          errorCode: snapshot.errorCode,
          serviceUrl: snapshot.serviceUrl,
          servingRevision: snapshot.servingRevision,
          latestReadyRevisionName: snapshot.latestReadyRevisionName,
          single100PercentTraffic: snapshot.single100PercentTraffic,
          revisionCandidateSha: snapshot.revisionCandidateSha,
          runtimeMapProviderMode: snapshot.runtimeMapProviderMode,
        },
        null,
        2,
      ),
    );
    if (!snapshot.ok) {
      console.error(
        `::error::Cloud Run before-probe readback failed (${snapshot.errorCode ?? "unknown"}): ${snapshot.errorMessage ?? "see snapshot"}`,
      );
      process.exitCode = 1;
    }
    return;
  }

  const { evaluation } = await runSharedDevReadback();
  console.log(
    JSON.stringify(
      {
        status: evaluation.status,
        failClosed: evaluation.failClosed,
        sharedDevMockModeReady: evaluation.sharedDevMockModeReady,
        servingRevision: evaluation.cloudRun.servingRevision,
        beforeAfterConsistent: evaluation.cloudRun.beforeAfterConsistent,
        servedCandidateSha: evaluation.provenance.servedCandidateSha,
        historicalMissingPassed: `${evaluation.probes.historicalMissingTiles.uniqueInventoryPassedCount}/${evaluation.probes.historicalMissingTiles.expectedCount}`,
        callcenterBrowserBuildVerified:
          evaluation.probes.callcenterBrowserBuild
            ?.compiledMockTileTemplatePresent ?? false,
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

const isDirectCliExecution =
  !process.env.VITEST &&
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]).endsWith("/shared-dev-readback.ts");

if (isDirectCliExecution) {
  main().catch((error: unknown) => {
    console.error(sanitizeReceiptErrorMessage(error));
    process.exitCode = 1;
  });
}
