import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import diagnosticsChannel from "node:diagnostics_channel";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startAriLoopbackServer } from "../voice-d2-live-provider/ari-loopback-leg.mjs";
import { loadAndVerifyAudioPack, sha256Buffer } from "./audio-pack.mjs";
import {
  DEFAULT_GEMINI_MAX_INPUT_TOKENS_PER_TURN,
  DEFAULT_GEMINI_MAX_OUTPUT_TOKENS_PER_RESPONSE,
  DEFAULT_MAPS_DESTINATIONS_ENABLED,
  DEFAULT_OPENAI_MAX_OUTPUT_TOKENS_PER_RESPONSE,
  DEFAULT_OPENAI_MAX_PROMPT_TEXT_TOKENS_PER_TURN,
  estimateWorstCaseMapsCallsForTool,
} from "./pricing-and-budget.mjs";
import { sanitizeApiEvent } from "./privacy-sanitizer.mjs";
import { isLoopbackUrl } from "./provider-usage-preload.mjs";
import { isValidGitSha, SHARED_COMPARISON_TIMEOUTS } from "./scenarios.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(__dirname, "provider-usage-preload.mjs");
const SECRET_VERSION_RE = /^[1-9]\d*$/;
export const MAPS_TOOL_NAMES = new Set([
  "resolve_location",
  "estimate_fare",
  "geocode_address",
  "prepare_booking_change",
  "respond_to_confirmation",
]);
export const BUILD_PROVENANCE_FILENAME = ".voice-compare-build-provenance.json";
const TRACKED_DIST_MODULES = Object.freeze([
  "server.js",
  "providers/native-voice/hosted-native-websocket.js",
  "providers/native-voice/openai-realtime-duplex-session.js",
  "dialogue/dialogue-provider-composition.js",
]);
const NON_ISOLATED_TARGET_RE =
  /(^|[-_])(prod|production|staging|shared)([-_]|$)/i;
const ISOLATED_CONTAINER_RE =
  /^(vpc|voice-compare|drts-vpc|drts-voice-compare)[-_][a-z0-9][a-z0-9._-]*$/i;
const SAFE_PG_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const VOICE_PARITY_TABLES = Object.freeze([
  "ops.phase1_owned_orders",
  "crm.phase1_call_sessions",
  "voice.session",
  "voice.intent",
  "voice.command_receipt",
]);

export function resolveRepoCandidateSha(repoRoot) {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    throw new Error("invalid_repo_root");
  }
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: path.resolve(repoRoot),
    encoding: "utf8",
  }).trim();
  if (!isValidGitSha(sha)) {
    throw new Error(`invalid_repo_candidate_sha:${sha}`);
  }
  return sha.toLowerCase();
}

function collectFilesRecursive(dirPath, { extensions, excludeNames = [] }) {
  if (!existsSync(dirPath)) return [];
  const excluded = new Set(excludeNames);
  const out = [];
  const walk = (curr) => {
    for (const ent of readdirSync(curr, { withFileTypes: true })) {
      if (excluded.has(ent.name)) continue;
      const full = path.join(curr, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (
        ent.isFile() &&
        extensions.some((ext) => ent.name.endsWith(ext))
      ) {
        out.push(full);
      }
    }
  };
  walk(dirPath);
  return out;
}

function digestFileEntries(rootDir, absPaths) {
  const rels = absPaths
    .map((abs) => ({
      abs,
      rel: path.relative(rootDir, abs).replaceAll("\\", "/"),
    }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const chunks = [];
  for (const { abs, rel } of rels) {
    chunks.push(Buffer.from(`${rel}\0`, "utf8"));
    chunks.push(readFileSync(abs));
    chunks.push(Buffer.from("\0", "utf8"));
  }
  return sha256Buffer(Buffer.concat(chunks));
}

export function computeWorkerSourcesFingerprint(repoRoot) {
  const resolvedRoot = path.resolve(repoRoot);
  const sourceExts = [".ts", ".mts", ".cts", ".js", ".json"];
  const files = [
    ...collectFilesRecursive(
      path.join(resolvedRoot, "apps/voice-media-worker/src"),
      { extensions: sourceExts },
    ),
    ...collectFilesRecursive(
      path.join(resolvedRoot, "packages/contracts/src"),
      { extensions: sourceExts },
    ),
    ...[
      "apps/voice-media-worker/package.json",
      "apps/voice-media-worker/tsconfig.json",
      "packages/contracts/package.json",
      "packages/contracts/tsconfig.json",
    ]
      .map((rel) => path.join(resolvedRoot, rel))
      .filter((abs) => existsSync(abs)),
  ];
  return digestFileEntries(resolvedRoot, files);
}

export function computeWorkerDistFingerprint(workerDistDir) {
  const resolvedDist = path.resolve(workerDistDir);
  const jsFiles = collectFilesRecursive(resolvedDist, {
    extensions: [".js"],
    excludeNames: [BUILD_PROVENANCE_FILENAME],
  });
  const distSha256 = digestFileEntries(resolvedDist, jsFiles);
  const entryPath = path.join(resolvedDist, "server.js");
  const entrySha256 = existsSync(entryPath)
    ? sha256Buffer(readFileSync(entryPath))
    : null;
  const moduleDigests = {};
  for (const rel of TRACKED_DIST_MODULES) {
    const abs = path.join(resolvedDist, rel);
    if (existsSync(abs)) {
      moduleDigests[rel] = sha256Buffer(readFileSync(abs));
    }
  }
  return { distSha256, entrySha256, moduleDigests };
}

function removeTsBuildInfoFiles(packageDir) {
  if (!existsSync(packageDir)) return;
  for (const ent of readdirSync(packageDir, { withFileTypes: true })) {
    if (ent.isFile() && ent.name.endsWith(".tsbuildinfo")) {
      rmSync(path.join(packageDir, ent.name), { force: true });
    }
  }
}

/**
 * Cleanly rebuilds `apps/voice-media-worker/dist` (and `@drts/contracts` if
 * missing) with TypeScript incremental cache disabled (`--incremental false`)
 * so repeated same-SHA rebuilds (e.g. trial -> full) never emit stale/empty
 * output. Writes build provenance binding the compiled JS artifacts to exact
 * git HEAD + source digest.
 */
export function buildCleanWorkerForCandidate(
  repoRoot,
  { execImpl = execFileSync } = {},
) {
  const resolvedRoot = path.resolve(repoRoot);
  const workerPkgDir = path.join(resolvedRoot, "apps/voice-media-worker");
  const workerDistDir = path.join(workerPkgDir, "dist");
  const contractsPkgDir = path.join(resolvedRoot, "packages/contracts");
  const contractsDistEntry = path.join(contractsPkgDir, "dist/index.js");
  const candidateSha = resolveRepoCandidateSha(resolvedRoot);
  const sourcesSha256 = computeWorkerSourcesFingerprint(resolvedRoot);

  if (!existsSync(contractsDistEntry)) {
    removeTsBuildInfoFiles(contractsPkgDir);
    execImpl(
      "pnpm",
      [
        "--filter",
        "@drts/contracts",
        "exec",
        "tsc",
        "-p",
        "tsconfig.json",
        "--incremental",
        "false",
      ],
      {
        cwd: resolvedRoot,
        stdio: "pipe",
        timeout: 120_000,
      },
    );
  }
  rmSync(workerDistDir, { recursive: true, force: true });
  removeTsBuildInfoFiles(workerPkgDir);
  execImpl(
    "pnpm",
    [
      "--filter",
      "@drts/voice-media-worker",
      "exec",
      "tsc",
      "-p",
      "tsconfig.json",
      "--incremental",
      "false",
    ],
    {
      cwd: resolvedRoot,
      stdio: "pipe",
      timeout: 120_000,
    },
  );

  const workerEntry = path.join(workerDistDir, "server.js");
  if (!existsSync(workerEntry)) {
    throw new Error(`missing_compiled_worker:${workerEntry}`);
  }
  const distFp = computeWorkerDistFingerprint(workerDistDir);
  const provenance = {
    schema_version: "1.0.0",
    candidate_sha: candidateSha,
    sources_sha256: sourcesSha256,
    dist_sha256: distFp.distSha256,
    entry_sha256: distFp.entrySha256,
    module_digests: distFp.moduleDigests,
    built_at: new Date().toISOString(),
  };
  writeFileSync(
    path.join(workerDistDir, BUILD_PROVENANCE_FILENAME),
    JSON.stringify(provenance, null, 2) + "\n",
    "utf8",
  );
  return provenance;
}

/**
 * Strictly verifies that `apps/voice-media-worker/dist` carries valid build
 * provenance matching live git HEAD, live source tree digest, and live dist JS
 * digest. Fails closed on missing, stale, or tampered artifacts.
 */
export function verifyCompiledWorkerProvenance(
  repoRoot,
  { expectedCandidateSha = null } = {},
) {
  const resolvedRoot = path.resolve(repoRoot);
  const workerDistDir = path.join(resolvedRoot, "apps/voice-media-worker/dist");
  const workerEntry = path.join(workerDistDir, "server.js");
  const provenancePath = path.join(workerDistDir, BUILD_PROVENANCE_FILENAME);

  if (!existsSync(workerEntry)) {
    throw new Error(
      `stale_or_unverified_worker_dist:missing_worker_entry:${workerEntry}`,
    );
  }
  if (!existsSync(provenancePath)) {
    throw new Error(
      `stale_or_unverified_worker_dist:missing_build_provenance:${provenancePath}`,
    );
  }
  let provenance;
  try {
    provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
  } catch {
    throw new Error("stale_or_unverified_worker_dist:corrupt_build_provenance");
  }
  const repoSha = resolveRepoCandidateSha(resolvedRoot);
  if (
    typeof provenance?.candidate_sha !== "string" ||
    provenance.candidate_sha.toLowerCase() !== repoSha
  ) {
    throw new Error(
      `stale_or_unverified_worker_dist:candidate_sha_mismatch:expected=${repoSha}:actual=${String(provenance?.candidate_sha)}`,
    );
  }
  if (
    expectedCandidateSha !== null &&
    provenance.candidate_sha.toLowerCase() !==
      expectedCandidateSha.toLowerCase()
  ) {
    throw new Error(
      `stale_or_unverified_worker_dist:expected_sha_mismatch:expected=${expectedCandidateSha.toLowerCase()}:actual=${provenance.candidate_sha.toLowerCase()}`,
    );
  }
  const liveSourcesSha256 = computeWorkerSourcesFingerprint(resolvedRoot);
  if (provenance.sources_sha256 !== liveSourcesSha256) {
    throw new Error("stale_or_unverified_worker_dist:source_digest_mismatch");
  }
  const liveDistFp = computeWorkerDistFingerprint(workerDistDir);
  if (
    provenance.dist_sha256 !== liveDistFp.distSha256 ||
    provenance.entry_sha256 !== liveDistFp.entrySha256
  ) {
    throw new Error("stale_or_unverified_worker_dist:dist_digest_mismatch");
  }
  return {
    workerEntry,
    workerDistDir,
    provenance,
  };
}

/**
 * Fetches an explicitly pinned numeric version of the OpenAI secret key.
 * NEVER uses "latest" and NEVER deletes or disables any secret version.
 */
export function fetchOpenAiSecretVersion({
  secretName = "drts-dev-voice-openai-api-key",
  secretVersion,
  gcpProject,
  execImpl = execFileSync,
}) {
  const version =
    secretVersion !== undefined && secretVersion !== null
      ? String(secretVersion).trim()
      : "";
  if (!SECRET_VERSION_RE.test(version)) {
    throw new Error("missing_or_invalid_openai_secret_version");
  }
  if (typeof gcpProject !== "string" || !gcpProject.trim()) {
    throw new Error("missing_gcp_project_for_secret_access");
  }
  const key = execImpl(
    "gcloud",
    [
      "secrets",
      "versions",
      "access",
      version,
      `--secret=${secretName}`,
      `--project=${gcpProject.trim()}`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, CLOUDSDK_CORE_DISABLE_PROMPTS: "1" },
    },
  ).trim();
  if (!key) {
    throw new Error("empty_openai_secret_value");
  }
  return { key, secretVersion: version };
}

export function mintGcloudAccessToken({ execImpl = execFileSync } = {}) {
  return execImpl("gcloud", ["auth", "print-access-token"], {
    encoding: "utf8",
    env: { ...process.env, CLOUDSDK_CORE_DISABLE_PROMPTS: "1" },
  }).trim();
}

export function computeOrdersSnapshotSha256(orders) {
  const canonical = Array.isArray(orders)
    ? [...orders]
        .map((o) => ({
          order_id: o.order_id ?? null,
          status: o.status ?? null,
          order_source: o.order_source ?? null,
          service_product_code: o.service_product_code ?? null,
        }))
        .sort((a, b) => String(a.order_id).localeCompare(String(b.order_id)))
    : [];
  return sha256Buffer(Buffer.from(JSON.stringify(canonical), "utf8"));
}

/**
 * Allocates an ephemeral free loopback TCP port on 127.0.0.1.
 */
export async function allocateFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/**
 * Returns a `bindApiForDatabase` callback that spawns an isolated per-provider
 * API subprocess pointed at the clone database (`DATABASE_URL`,
 * `VOICE_COMPARE_DB_NAME`, `API_PORT`, `GOOGLE_MAPS_DESTINATIONS_ENABLED`).
 * Waits for either a JSON line `{ "apiBaseUrl": "..." }` on stdout or HTTP 200
 * from `http://127.0.0.1:<port>/api/health`.
 */
export function createCommandApiBinder({
  command,
  cwd = process.cwd(),
  env = {},
  mapsDestinationsEnabled = DEFAULT_MAPS_DESTINATIONS_ENABLED,
  readyTimeoutMs = 30_000,
  requireLoopback = true,
  spawnImpl = spawn,
}) {
  if (typeof command !== "string" || !command.trim()) {
    throw new Error("invalid_api_bind_command");
  }
  const cmdStr = command.trim();

  return async function bindApiForDatabase({
    provider,
    databaseName,
    databaseUrl,
    pgContainer,
    pgHost,
    pgPort,
    pgUser,
  }) {
    const port = await allocateFreeLoopbackPort();
    const childEnv = {
      ...process.env,
      ...env,
      DATABASE_URL: databaseUrl,
      VOICE_COMPARE_PROVIDER: String(provider ?? "default"),
      VOICE_COMPARE_DB_NAME: String(databaseName),
      VOICE_COMPARE_PG_CONTAINER: String(pgContainer ?? ""),
      VOICE_COMPARE_PG_HOST: String(pgHost ?? "127.0.0.1"),
      VOICE_COMPARE_PG_PORT: String(pgPort ?? 5432),
      VOICE_COMPARE_PG_USER: String(pgUser ?? "drts"),
      API_HOST: "127.0.0.1",
      API_PORT: String(port),
      GOOGLE_MAPS_DESTINATIONS_ENABLED: mapsDestinationsEnabled
        ? "true"
        : "false",
      GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_SEARCH: mapsDestinationsEnabled
        ? "3"
        : "0",
      GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_CALL: mapsDestinationsEnabled
        ? "3"
        : "0",
    };

    const child = spawnImpl("bash", ["-lc", cmdStr], {
      cwd: path.resolve(cwd),
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stderrChunks = [];
    let stdoutBuf = "";
    let exited = false;
    let exitCode = null;
    let exitSignal = null;
    let resolvedUrl = null;

    child.stderr?.on("data", (d) => {
      if (stderrChunks.length < 20) stderrChunks.push(String(d).slice(0, 400));
    });
    child.stdout?.on("data", (d) => {
      stdoutBuf += String(d);
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (typeof parsed?.apiBaseUrl === "string" && parsed.apiBaseUrl) {
            resolvedUrl = parsed.apiBaseUrl.trim();
          }
        } catch {
          // ignore non-JSON log lines
        }
      }
    });
    child.once("exit", (code, sig) => {
      exited = true;
      exitCode = code;
      exitSignal = sig;
    });

    const closeChild = async () => {
      if (exited || child.exitCode !== null) return;
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 2_000);
        if (typeof timer.unref === "function") timer.unref();
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    };

    const defaultHealthUrl = `http://127.0.0.1:${port}/api/health`;
    const deadline = Date.now() + readyTimeoutMs;
    while (!resolvedUrl && Date.now() < deadline) {
      if (exited) {
        throw new Error(
          `api_bind_cmd_failed:exit=${String(exitCode)}:signal=${String(exitSignal)}:${stderrChunks.join("").trim()}`,
        );
      }
      try {
        const resp = await fetch(defaultHealthUrl, {
          signal: AbortSignal.timeout(500),
        });
        if (resp.ok) {
          resolvedUrl = `http://127.0.0.1:${port}/api`;
          break;
        }
      } catch {
        // still starting up
      }
      await sleep(50);
    }

    if (!resolvedUrl) {
      await closeChild();
      throw new Error(
        `api_bind_cmd_timeout:${databaseName}:${stderrChunks.join("").trim()}`,
      );
    }
    if (requireLoopback && !isLoopbackUrl(resolvedUrl)) {
      await closeChild();
      throw new Error(`bound_api_url_must_be_loopback:${resolvedUrl}`);
    }

    return {
      apiBaseUrl: resolvedUrl,
      pid: child.pid ?? null,
      env: childEnv,
      close: closeChild,
    };
  };
}

/**
 * Parameterized isolated PostgreSQL adapter using immutable baseline template
 * database cloning (`CREATE DATABASE ... WITH TEMPLATE ...`).
 *
 * - Strictly rejects unproven or non-isolated targets (positive-proof naming
 *   AND Docker isolation inspection).
 * - NEVER executes `DELETE FROM` on any table, preserving all foreign keys
 *   and append-only triggers across the full schema (e.g. V0086, V0092).
 * - Gives every provider run its own fresh clone database (or a validated
 *   pre-cloned per-provider DB via `pgDatabaseByProvider`) and optionally
 *   binds a per-provider API instance via `bindApiForDatabase`.
 * - Exposes `verifyApiDatabaseBinding` to prove via a unique clone DB nonce
 *   that the live API actually reads the target clone database and has the
 *   expected Google Maps Destinations configuration BEFORE dialing any call.
 * - Leaves the baseline database and its `voice.admissionStopped` flag
 *   completely untouched, dropping all created clone/template DBs on restore.
 */
export function createPostgresDbAdapter({
  pgContainer,
  pgUser = "drts",
  pgDatabase = "drts",
  pgHost = "127.0.0.1",
  pgPort = 5432,
  pgPassword = null,
  pgDatabaseByProvider = null,
  bindApiForDatabase = null,
  verifyDockerIsolation = true,
  execImpl = execFileSync,
}) {
  if (typeof pgContainer !== "string" || !pgContainer.trim()) {
    throw new Error("missing_pg_container");
  }
  const trimmedContainer = pgContainer.trim();
  const trimmedDb = String(pgDatabase ?? "").trim();
  const trimmedUser = String(pgUser ?? "").trim();
  const trimmedHost = String(pgHost ?? "").trim();
  const portNum = Number(pgPort);
  if (!Number.isSafeInteger(portNum) || portNum <= 0 || portNum > 65535) {
    throw new Error(`invalid_pg_port:${String(pgPort)}`);
  }
  if (trimmedHost !== "127.0.0.1" && trimmedHost !== "localhost") {
    throw new Error(`refusing_db_reset_non_loopback_host:${trimmedHost}`);
  }
  if (
    NON_ISOLATED_TARGET_RE.test(trimmedContainer) ||
    !ISOLATED_CONTAINER_RE.test(trimmedContainer) ||
    NON_ISOLATED_TARGET_RE.test(trimmedDb) ||
    !SAFE_PG_IDENT_RE.test(trimmedDb) ||
    !SAFE_PG_IDENT_RE.test(trimmedUser)
  ) {
    throw new Error(
      `refusing_db_reset_unproven_isolated_target:${trimmedContainer}/${trimmedDb}`,
    );
  }

  const fixedDbByProvider = new Map();
  if (pgDatabaseByProvider && typeof pgDatabaseByProvider === "object") {
    const seenFixedDbs = new Set();
    for (const [prov, dbNameRaw] of Object.entries(pgDatabaseByProvider)) {
      if (dbNameRaw === undefined || dbNameRaw === null || dbNameRaw === "") {
        continue;
      }
      const dbName = String(dbNameRaw).trim();
      if (
        NON_ISOLATED_TARGET_RE.test(dbName) ||
        !SAFE_PG_IDENT_RE.test(dbName) ||
        dbName === trimmedDb
      ) {
        throw new Error(`invalid_provider_db_override:${prov}:${dbName}`);
      }
      if (seenFixedDbs.has(dbName)) {
        throw new Error(`duplicate_provider_db_override:${dbName}`);
      }
      seenFixedDbs.add(dbName);
      fixedDbByProvider.set(prov, dbName);
    }
  }

  let isolationVerified = false;
  let baseline = null;
  let activeDb = null;
  let activeProvider = null;
  const preparedByProvider = new Map();
  let cloneSeq = 0;
  const runToken = randomBytes(4).toString("hex");
  const createdDatabases = [];
  const savedFixedDbFlags = new Map();

  function verifyContainerIsolation() {
    if (isolationVerified || !verifyDockerIsolation) {
      isolationVerified = true;
      return true;
    }
    let rawInspect;
    try {
      rawInspect = execImpl(
        "docker",
        ["inspect", "--format", "{{json .}}", trimmedContainer],
        { encoding: "utf8" },
      );
    } catch (err) {
      throw new Error(
        `refusing_db_reset_unproven_isolated_container:${trimmedContainer}:${err instanceof Error ? err.message : "inspect_failed"}`,
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(String(rawInspect).trim());
    } catch {
      throw new Error(
        `refusing_db_reset_unproven_isolated_container:${trimmedContainer}:invalid_inspect_json`,
      );
    }
    const info = Array.isArray(parsed) ? parsed[0] : parsed;
    const labels = info?.Config?.Labels ?? info?.Labels ?? {};
    const labeledIsolated =
      labels?.["drts.voice_comparison_isolated"] === "true";
    const networkMode = info?.HostConfig?.NetworkMode ?? "";
    const mounts = Array.isArray(info?.Mounts) ? info.Mounts : [];
    const dataMounts = mounts.filter(
      (m) =>
        typeof m?.Destination === "string" &&
        m.Destination.startsWith("/var/lib/postgresql/data"),
    );
    const ANONYMOUS_DOCKER_VOLUME_RE = /^[0-9a-f]{64}$/i;
    const hasPersistentDataMount = dataMounts.some(
      (m) =>
        m?.Type === "bind" ||
        (m?.Type === "volume" &&
          typeof m?.Name === "string" &&
          m.Name.trim().length > 0 &&
          !ANONYMOUS_DOCKER_VOLUME_RE.test(m.Name.trim())),
    );
    if (
      !labeledIsolated &&
      !(networkMode === "none" && !hasPersistentDataMount)
    ) {
      throw new Error(
        `refusing_db_reset_unproven_isolated_container:${trimmedContainer}`,
      );
    }
    isolationVerified = true;
    return true;
  }

  function psql(
    sql,
    { database = activeDb ?? trimmedDb, useStdin = false } = {},
  ) {
    if (!SAFE_PG_IDENT_RE.test(database)) {
      throw new Error(`invalid_pg_database:${String(database)}`);
    }
    const envArgs = pgPassword !== null ? ["-e", "PGPASSWORD"] : [];
    const portArgs = portNum !== 5432 ? ["-p", String(portNum)] : [];
    const baseArgs = [
      "exec",
      ...(useStdin ? ["-i"] : []),
      ...envArgs,
      trimmedContainer,
      "psql",
      "-h",
      trimmedHost,
      ...portArgs,
      "-U",
      trimmedUser,
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
      "-XAtq",
    ];
    const execOpts = {
      encoding: "utf8",
      ...(pgPassword !== null
        ? { env: { ...process.env, PGPASSWORD: String(pgPassword) } }
        : {}),
      ...(useStdin ? { input: sql } : {}),
    };
    if (useStdin) {
      return execImpl("docker", [...baseArgs, "-f", "-"], execOpts).trim();
    }
    return execImpl("docker", [...baseArgs, "-c", sql], execOpts).trim();
  }

  function buildDatabaseUrl(databaseName) {
    const auth =
      pgPassword !== null
        ? `${encodeURIComponent(trimmedUser)}:${encodeURIComponent(String(pgPassword))}`
        : encodeURIComponent(trimmedUser);
    return `postgresql://${auth}@${trimmedHost}:${portNum}/${encodeURIComponent(databaseName)}`;
  }

  function sanitizeProviderSlug(provider) {
    const slug = String(provider ?? "default")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 16);
    return slug || "default";
  }

  function getOrdersSnapshot(database = activeDb ?? trimmedDb) {
    const out = psql(
      `SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'order_id', order_id,
        'order_no', order_no,
        'status', status,
        'order_source', order_source,
        'call_id', call_id,
        'service_product_code', service_product_code,
        'created_at', created_at
      ) ORDER BY created_at ASC), '[]'::jsonb) FROM ops.phase1_owned_orders;`,
      { database },
    );
    return out ? JSON.parse(out) : [];
  }

  function getVoiceParityDigest(database = activeDb ?? trimmedDb) {
    const counts = {};
    for (const fullName of VOICE_PARITY_TABLES) {
      const [schema, table] = fullName.split(".");
      const existsOut = psql(
        `SELECT to_regclass('${schema}.${table}') IS NOT NULL;`,
        { database },
      );
      if (existsOut !== "t" && existsOut !== "true") {
        counts[fullName] = null;
        continue;
      }
      const cOut = psql(`SELECT count(*)::int FROM ${schema}.${table};`, {
        database,
      });
      counts[fullName] = Number.parseInt(cOut, 10) || 0;
    }
    return sha256Buffer(Buffer.from(JSON.stringify(counts), "utf8"));
  }

  function getAdmissionFlagState(database = activeDb ?? trimmedDb) {
    const out = psql(
      `SELECT COALESCE(jsonb_build_object(
        'enabled', enabled,
        'description', description
      ), NULL) FROM admin.feature_flags
       WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL
       LIMIT 1;`,
      { database },
    );
    if (!out) return { existed: false, enabled: null, description: null };
    const parsed = JSON.parse(out);
    return {
      existed: true,
      enabled: Boolean(parsed.enabled),
      description:
        typeof parsed.description === "string" ? parsed.description : "",
    };
  }

  function setGlobalKillSwitch(active, reason = "comparison_runner") {
    if (!activeDb) {
      throw new Error("refusing_mutation_of_baseline_database");
    }
    const safeReason = String(reason).replace(/'/g, "''");
    psql(
      `UPDATE admin.feature_flags
       SET enabled = ${active ? "true" : "false"}, description = '${safeReason}', updated_at = now()
       WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL;`,
      { database: activeDb },
    );
  }

  function queryActiveDb(sql, { useStdin = false } = {}) {
    if (!activeDb) {
      throw new Error("no_active_clone_database");
    }
    return psql(sql, { database: activeDb, useStdin });
  }

  function captureBaseline() {
    if (baseline) return baseline;
    verifyContainerIsolation();
    const originalAdmissionFlag = getAdmissionFlagState(trimmedDb);
    const orders = getOrdersSnapshot(trimmedDb);
    const baselineOrdersSha256 = computeOrdersSnapshotSha256(orders);
    const baselineVoiceParityDigest = getVoiceParityDigest(trimmedDb);
    const templateDb = `vpc_tpl_${runToken}`;
    psql(
      `CREATE DATABASE "${templateDb}" WITH TEMPLATE "${trimmedDb}" OWNER "${trimmedUser}";`,
      { database: "postgres" },
    );
    createdDatabases.push(templateDb);
    baseline = {
      originalAdmissionFlag,
      templateDb,
      baselineOrdersSha256,
      baselineOrdersCount: orders.length,
      baselineVoiceParityDigest,
    };
    return baseline;
  }

  async function closeProviderApi(provider) {
    const key = provider || "default";
    const entry = preparedByProvider.get(key);
    if (!entry?.boundApi) return;
    const api = entry.boundApi;
    entry.boundApi = null;
    if (typeof api.close === "function") {
      await api.close();
    }
  }

  async function restoreOriginalState() {
    const closePromises = [];
    for (const entry of preparedByProvider.values()) {
      if (entry?.boundApi) {
        const api = entry.boundApi;
        entry.boundApi = null;
        if (typeof api.close === "function") {
          closePromises.push(Promise.resolve().then(() => api.close()));
        }
      }
    }
    if (closePromises.length > 0) {
      await Promise.allSettled(closePromises);
    }
    preparedByProvider.clear();
    activeDb = null;
    activeProvider = null;
    for (const [fixedDb, prevFlag] of savedFixedDbFlags.entries()) {
      if (!SAFE_PG_IDENT_RE.test(fixedDb)) continue;
      try {
        const safeReason = String(prevFlag.description ?? "").replace(
          /'/g,
          "''",
        );
        psql(
          `UPDATE admin.feature_flags
           SET enabled = ${prevFlag.enabled ? "true" : "false"}, description = '${safeReason}', updated_at = now()
           WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL;`,
          { database: fixedDb },
        );
      } catch {
        // best effort on caller-managed fixed DBs
      }
    }
    savedFixedDbFlags.clear();
    const droppedDatabases = [];
    const toDrop = [...createdDatabases].reverse();
    createdDatabases.length = 0;
    for (const dbName of toDrop) {
      if (!SAFE_PG_IDENT_RE.test(dbName)) continue;
      psql(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`, {
        database: "postgres",
      });
      droppedDatabases.push(dbName);
    }
    if (!baseline) {
      return {
        restored: droppedDatabases.length > 0,
        reason:
          droppedDatabases.length > 0
            ? "clones_dropped"
            : "no_baseline_captured",
        droppedDatabases,
      };
    }
    const baselineFlag = getAdmissionFlagState(trimmedDb);
    return {
      restored: true,
      admissionStopped: baselineFlag.enabled,
      droppedDatabases,
    };
  }

  function formatPreparedInfo(entry, actualSha, ordersCount) {
    return {
      initialDbStateSha256: actualSha,
      ordersCount,
      databaseName: entry.databaseName,
      databaseUrl: entry.databaseUrl,
      apiBaseUrl: entry.apiBaseUrl,
      activate: () => activateProviderEnvironment({ provider: entry.provider }),
      closeApi: () => closeProviderApi(entry.provider),
      restoreOriginalState,
    };
  }

  async function activateProviderEnvironment({ provider } = {}) {
    const snap = captureBaseline();
    const key = provider || "default";
    const entry = preparedByProvider.get(key);
    if (!entry) {
      throw new Error(`provider_environment_not_prepared:${key}`);
    }
    activeProvider = key;
    activeDb = entry.databaseName;

    const orders = getOrdersSnapshot(activeDb);
    const actualSha = computeOrdersSnapshotSha256(orders);
    if (actualSha !== snap.baselineOrdersSha256) {
      throw new Error(
        `baseline_restore_mismatch:expected=${snap.baselineOrdersSha256}:actual=${actualSha}`,
      );
    }
    const actualParity = getVoiceParityDigest(activeDb);
    if (actualParity !== snap.baselineVoiceParityDigest) {
      throw new Error(
        `baseline_voice_parity_mismatch:expected=${snap.baselineVoiceParityDigest}:actual=${actualParity}`,
      );
    }
    return formatPreparedInfo(entry, actualSha, orders.length);
  }

  async function prepareProviderEnvironment({ provider } = {}) {
    const snap = captureBaseline();
    const key = provider || "default";
    if (preparedByProvider.has(key)) {
      return activateProviderEnvironment({ provider: key });
    }
    const fixedDb =
      provider && fixedDbByProvider.has(provider)
        ? fixedDbByProvider.get(provider)
        : null;
    let targetDb;
    if (fixedDb) {
      targetDb = fixedDb;
      if (!savedFixedDbFlags.has(fixedDb)) {
        savedFixedDbFlags.set(fixedDb, getAdmissionFlagState(fixedDb));
      }
    } else {
      cloneSeq += 1;
      targetDb = `vpc_run_${runToken}_${sanitizeProviderSlug(provider)}_${cloneSeq}`;
      psql(
        `CREATE DATABASE "${targetDb}" WITH TEMPLATE "${snap.templateDb}" OWNER "${trimmedUser}";`,
        { database: "postgres" },
      );
      createdDatabases.push(targetDb);
    }
    activeProvider = key;
    activeDb = targetDb;

    psql(
      `UPDATE admin.feature_flags
       SET enabled = false, description = 'Reset admission state for comparison run', updated_at = now()
       WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL;`,
      { database: activeDb },
    );

    const orders = getOrdersSnapshot(activeDb);
    const actualSha = computeOrdersSnapshotSha256(orders);
    if (actualSha !== snap.baselineOrdersSha256) {
      throw new Error(
        `baseline_restore_mismatch:expected=${snap.baselineOrdersSha256}:actual=${actualSha}`,
      );
    }
    const actualParity = getVoiceParityDigest(activeDb);
    if (actualParity !== snap.baselineVoiceParityDigest) {
      throw new Error(
        `baseline_voice_parity_mismatch:expected=${snap.baselineVoiceParityDigest}:actual=${actualParity}`,
      );
    }

    const databaseUrl = buildDatabaseUrl(activeDb);
    let boundApi = null;
    let boundApiBaseUrl = null;
    if (typeof bindApiForDatabase === "function") {
      const bound = await bindApiForDatabase({
        provider: key,
        databaseName: activeDb,
        databaseUrl,
        pgContainer: trimmedContainer,
        pgHost: trimmedHost,
        pgPort: portNum,
        pgUser: trimmedUser,
      });
      if (!bound || typeof bound.apiBaseUrl !== "string" || !bound.apiBaseUrl) {
        throw new Error(`invalid_bound_api_for_database:${activeDb}`);
      }
      boundApi = bound;
      boundApiBaseUrl = bound.apiBaseUrl;
    }

    const entry = {
      provider: key,
      databaseName: activeDb,
      databaseUrl,
      boundApi,
      apiBaseUrl: boundApiBaseUrl,
      initialDbStateSha256: actualSha,
      ordersCount: orders.length,
    };
    preparedByProvider.set(key, entry);
    return formatPreparedInfo(entry, actualSha, orders.length);
  }

  async function resetDbState({ provider } = {}) {
    const key = provider || "default";
    if (preparedByProvider.has(key)) {
      return activateProviderEnvironment({ provider: key });
    }
    return prepareProviderEnvironment({ provider: key });
  }

  async function verifyApiDatabaseBinding({
    provider = null,
    databaseName = null,
    apiBaseUrl = null,
    expectedMapsDestinationsEnabled = DEFAULT_MAPS_DESTINATIONS_ENABLED,
    authHeaders = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = 10_000,
  } = {}) {
    const entry = provider ? preparedByProvider.get(provider) : null;
    const targetDb = databaseName ?? entry?.databaseName ?? activeDb;
    const targetBoundApi =
      entry?.boundApi ??
      (activeProvider
        ? (preparedByProvider.get(activeProvider)?.boundApi ?? null)
        : null);
    const resolvedApiBaseUrl = apiBaseUrl ?? entry?.apiBaseUrl ?? null;
    if (!targetDb) {
      throw new Error("no_active_clone_database_for_binding_check");
    }
    if (typeof resolvedApiBaseUrl !== "string" || !resolvedApiBaseUrl.trim()) {
      throw new Error(`missing_api_base_url_for_binding_check:${targetDb}`);
    }
    const normalizedBase = resolvedApiBaseUrl.trim().replace(/\/+$/, "");
    const apiOrigin = new URL(normalizedBase).origin;
    const nonce = `vpc_db_probe_${randomBytes(8).toString("hex")}`;
    const prevFlag = getAdmissionFlagState(targetDb);
    const prevDescEscaped = String(prevFlag.description ?? "").replace(
      /'/g,
      "''",
    );
    const markerDesc = `vpc_binding_check:${nonce}`;
    psql(
      `UPDATE admin.feature_flags
       SET description = '${markerDesc}', updated_at = now()
       WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL;`,
      { database: targetDb },
    );

    let destinationsProof = null;
    try {
      const baselineFlag = getAdmissionFlagState(trimmedDb);
      if (String(baselineFlag.description ?? "").includes(nonce)) {
        throw new Error(`baseline_database_mutated_during_probe:${trimmedDb}`);
      }

      const headers = {
        Accept: "application/json",
        ...(authHeaders && typeof authHeaders === "object" ? authHeaders : {}),
      };
      const readDescriptionFromPayload = (payload) => {
        const items = payload?.data?.items;
        if (Array.isArray(items)) {
          const hit = items.find(
            (item) =>
              item?.flagKey === "voice.admissionStopped" ||
              item?.flag_key === "voice.admissionStopped",
          );
          if (typeof hit?.description === "string") return hit.description;
        }
        if (typeof payload?.data?.description === "string") {
          return payload.data.description;
        }
        if (typeof payload?.description === "string") {
          return payload.description;
        }
        return null;
      };

      let observedDesc = null;
      let probeStatus = null;
      const probeUrls = [
        `${normalizedBase}/admin/voice/governance/kill-switches`,
        `${normalizedBase}/admin/flags/voice.admissionStopped`,
      ];
      for (const probeUrl of probeUrls) {
        const resp = await fetchImpl(probeUrl, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        probeStatus = resp.status;
        if (resp.ok) {
          const payload = await resp.json().catch(() => null);
          observedDesc = readDescriptionFromPayload(payload);
          if (observedDesc !== null) break;
        } else if (resp.status !== 404 && resp.status !== 403) {
          break;
        }
      }

      if (!observedDesc || !observedDesc.includes(nonce)) {
        throw new Error(
          `api_db_binding_verification_failed:${targetDb}:marker_not_observed_on_api:status=${String(probeStatus)}`,
        );
      }

      // Verify Google Maps Destinations setting matches condition on the API.
      let healthPayload = null;
      for (const healthUrl of [
        `${normalizedBase}/health`,
        `${apiOrigin}/health`,
      ]) {
        const hResp = await fetchImpl(healthUrl, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (hResp.ok) {
          healthPayload = await hResp.json().catch(() => null);
          if (healthPayload) break;
        }
      }
      if (!healthPayload) {
        throw new Error(
          `api_health_check_failed_during_binding_verify:${normalizedBase}`,
        );
      }
      const mp = healthPayload.mapProvider ?? healthPayload.data?.mapProvider;
      const explicitDest =
        mp?.googleDestinationsEnabled ??
        mp?.destinationsEnabled ??
        healthPayload.googleDestinations?.enabled ??
        healthPayload.data?.googleDestinations?.enabled ??
        null;
      const effectiveBackend = mp?.effectiveBackend ?? null;

      if (expectedMapsDestinationsEnabled === false) {
        if (explicitDest === true) {
          throw new Error(
            "api_maps_destinations_not_disabled:api_reported_enabled",
          );
        }
        if (explicitDest === false) {
          destinationsProof = "api_health_explicit_false";
        } else if (effectiveBackend === "mock") {
          destinationsProof = "api_health_mock_backend";
        } else if (
          targetBoundApi?.env?.GOOGLE_MAPS_DESTINATIONS_ENABLED === "false"
        ) {
          let procVerified = true;
          if (
            typeof targetBoundApi.pid === "number" &&
            targetBoundApi.pid > 0 &&
            existsSync(`/proc/${targetBoundApi.pid}/environ`)
          ) {
            try {
              const rawEnv = readFileSync(
                `/proc/${targetBoundApi.pid}/environ`,
                "utf8",
              );
              const entries = rawEnv.split("\0");
              const destEntry = entries.find((e) =>
                e.startsWith("GOOGLE_MAPS_DESTINATIONS_ENABLED="),
              );
              procVerified =
                destEntry === "GOOGLE_MAPS_DESTINATIONS_ENABLED=false";
            } catch {
              procVerified = true;
            }
          }
          if (!procVerified) {
            throw new Error(
              "api_maps_destinations_not_disabled:proc_env_mismatch",
            );
          }
          destinationsProof = "spawned_api_env_false";
        } else {
          throw new Error("api_maps_destinations_status_unverifiable");
        }
      } else if (explicitDest === false) {
        throw new Error(
          "api_maps_destinations_mismatch:expected_enabled_got_disabled",
        );
      } else {
        destinationsProof =
          explicitDest === true ? "api_health_explicit_true" : "unchecked";
      }
    } finally {
      psql(
        `UPDATE admin.feature_flags
         SET description = '${prevDescEscaped}', updated_at = now()
         WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL;`,
        { database: targetDb },
      );
    }

    return {
      ok: true,
      databaseName: targetDb,
      apiBaseUrl: normalizedBase,
      nonceVerified: true,
      mapsDestinationsEnabled: Boolean(expectedMapsDestinationsEnabled),
      destinationsProof,
    };
  }

  return {
    activateProviderEnvironment,
    captureBaseline,
    closeProviderApi,
    getActiveBoundApi: () =>
      activeProvider
        ? (preparedByProvider.get(activeProvider)?.boundApi ?? null)
        : null,
    getActiveDatabaseName: () => activeDb,
    getPreparedDatabaseName: (provider) =>
      preparedByProvider.get(provider || "default")?.databaseName ?? null,
    getAdmissionFlagState,
    getOrdersSnapshot,
    getVoiceParityDigest,
    prepareProviderEnvironment,
    queryActiveDb,
    resetDbState,
    restoreOriginalState,
    setGlobalKillSwitch,
    verifyApiDatabaseBinding,
    verifyContainerIsolation,
  };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (typeof timer.unref === "function") timer.unref();
  });
}

function waitFor(fn, timeoutMs, intervalMs = 50, signal = null) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const check = () => {
      if (signal?.aborted) return resolve(false);
      if (fn()) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, intervalMs);
    };
    check();
  });
}

function verifyUtteranceIntegrity(audioDir, manifestById, utteranceId, frames) {
  const entry = manifestById.get(utteranceId);
  if (!entry) {
    throw new Error(`audio_pack_missing_utterance:${utteranceId}`);
  }
  const filePath = path.join(audioDir, path.basename(entry.file));
  const rawBytes = readFileSync(filePath);
  const actualSha = sha256Buffer(rawBytes);
  if (rawBytes.byteLength !== entry.byte_length || actualSha !== entry.sha256) {
    throw new Error(`audio_pack_runtime_mismatch:${utteranceId}`);
  }
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error(`audio_pack_empty_frames:${utteranceId}`);
  }
  return actualSha;
}

/**
 * Starts a loopback TTS accounting proxy so every Google Cloud TTS request
 * made by the worker reserves char cost against `googleLedger` BEFORE
 * forwarding, commits on completion, and permanently retains uncertain
 * reservations after upstream dispatch errors/timeouts.
 */
export async function startGoogleTtsAccountingProxy({
  targetUrl,
  googleLedger,
  getActiveProvider = () => "unknown",
  onBudgetStop = null,
  isEgressBlocked = () => false,
  upstreamTimeoutMs = 15_000,
}) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      if (isEgressBlocked()) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "s7_tts_egress_blocked",
              message: "TTS egress blocked during S7 kill-switch check",
            },
          }),
        );
        return;
      }
      const reqBuf = Buffer.concat(chunks);
      let charCount = 0;
      try {
        const parsed = JSON.parse(reqBuf.toString("utf8"));
        const text = parsed?.input?.text ?? "";
        charCount = typeof text === "string" ? text.length : 0;
      } catch {
        charCount = 0;
      }
      let reservation = null;
      if (googleLedger && charCount > 0) {
        reservation = googleLedger.reserveTts({
          chars: charCount,
          sourceProvider: getActiveProvider() ?? "unknown",
          label: "worker_confirmation_readback",
        });
        if (!reservation.ok) {
          onBudgetStop?.(reservation.reason);
          res.statusCode = 429;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: {
                code: reservation.reason,
                message: "Google shared budget exceeded before TTS call",
              },
            }),
          );
          return;
        }
      }
      let dispatchedUpstream = false;
      try {
        const fwdHeaders = { ...req.headers };
        delete fwdHeaders.host;
        delete fwdHeaders["content-length"];
        dispatchedUpstream = true;
        const up = await fetch(targetUrl, {
          method: req.method,
          headers: fwdHeaders,
          body: reqBuf,
          signal: AbortSignal.timeout(upstreamTimeoutMs),
        });
        const respBuf = Buffer.from(await up.arrayBuffer());
        if (reservation?.ok) {
          googleLedger.commitTts(reservation.reservationId, {
            actualChars: charCount,
          });
        }
        res.statusCode = up.status;
        for (const [k, v] of up.headers.entries()) {
          if (
            k.toLowerCase() === "transfer-encoding" ||
            k.toLowerCase() === "content-encoding"
          ) {
            continue;
          }
          res.setHeader(k, v);
        }
        res.end(respBuf);
      } catch (err) {
        if (reservation?.ok) {
          if (dispatchedUpstream) {
            googleLedger.retainUncertainReservation(reservation.reservationId, {
              reason: "google_tts_upstream_outcome_unknown",
            });
            onBudgetStop?.("google_tts_upstream_outcome_unknown");
          } else {
            googleLedger.releaseReservation(reservation.reservationId);
          }
        }
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "TTS_PROXY_ERROR",
              message: err instanceof Error ? err.message : "proxy_error",
            },
          }),
        );
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/text:synthesize`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Starts a transparent loopback API observer & Google Maps accounting proxy.
 * Reserves worst-case Google Maps + Destinations/geocode SKUs against
 * `googleLedger` BEFORE forwarding `/tool-executions` requests for all
 * Maps-capable tools (including `prepare_booking_change` and
 * `respond_to_confirmation`).
 */
export async function startVoiceApiAccountingProxy({
  targetBaseUrl,
  googleLedger = null,
  getActiveProvider = () => "unknown",
  onBudgetStop = null,
  isEgressBlocked = () => false,
  onObservedEvent = null,
  getActiveScenarioId = () => null,
  mapsDestinationsEnabled = true,
  maxDestinationsPerSearch = 3,
  upstreamTimeoutMs = 25_000,
}) {
  const apiBaseUrlParsed = new URL(targetBaseUrl);
  const apiBaseOrigin = apiBaseUrlParsed.origin;
  const apiBasePath = apiBaseUrlParsed.pathname.replace(/\/+$/, "");
  const apiBaseNormalized = targetBaseUrl.replace(/\/+$/, "");

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const reqBuf = Buffer.concat(chunks);
      const reqText = reqBuf.toString("utf8");
      const reqUrl = req.url || "/";
      let reqJson = null;
      try {
        reqJson = reqText ? JSON.parse(reqText) : null;
      } catch {
        reqJson = null;
      }

      // Charge worst-case Google Maps + Destinations/geocode SKUs into the
      // shared US$2 Google ledger BEFORE forwarding (applies to BOTH providers!).
      let mapsReservation = null;
      const toolName = reqJson?.toolCall?.name ?? reqJson?.toolName ?? null;
      const toolInput = reqJson?.toolCall?.arguments ?? reqJson?.input ?? {};
      const isMapsToolCall =
        reqUrl.includes("/tool-executions") &&
        typeof toolName === "string" &&
        MAPS_TOOL_NAMES.has(toolName);
      if (isMapsToolCall && isEgressBlocked()) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "s7_maps_egress_blocked",
              message: "Maps-capable tool egress blocked during S7 check",
            },
          }),
        );
        return;
      }
      if (googleLedger && isMapsToolCall) {
        const items = estimateWorstCaseMapsCallsForTool(toolName, toolInput, {
          destinationsEnabled: mapsDestinationsEnabled,
          maxDestinationsPerSearch,
        });
        mapsReservation = googleLedger.reserveMaps({
          items,
          sourceProvider: getActiveProvider() ?? "unknown",
          label: toolName,
        });
        if (!mapsReservation.ok) {
          onBudgetStop?.(mapsReservation.reason);
          res.statusCode = 429;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: {
                code: mapsReservation.reason,
                message: "Google shared budget exceeded before Maps call",
              },
            }),
          );
          return;
        }
      }

      const targetUrl =
        apiBasePath && reqUrl.startsWith(apiBasePath)
          ? `${apiBaseOrigin}${reqUrl}`
          : `${apiBaseNormalized}${reqUrl}`;
      const fwdHeaders = { ...req.headers };
      delete fwdHeaders.host;
      delete fwdHeaders["content-length"];
      let dispatchedUpstream = false;
      try {
        dispatchedUpstream = true;
        const up = await fetch(targetUrl, {
          method: req.method,
          headers: fwdHeaders,
          body:
            req.method === "GET" || req.method === "HEAD" ? undefined : reqBuf,
          signal: AbortSignal.timeout(upstreamTimeoutMs),
        });
        const respBuf = Buffer.from(await up.arrayBuffer());
        const respText = respBuf.toString("utf8");
        if (mapsReservation?.ok) {
          let actualItems = null;
          const reportedHeader = up.headers.get("x-drts-google-maps-requests");
          if (reportedHeader) {
            try {
              const parsedHeader = JSON.parse(reportedHeader);
              if (Array.isArray(parsedHeader) && parsedHeader.length > 0) {
                actualItems = parsedHeader;
              }
            } catch {
              actualItems = null;
            }
          }
          googleLedger.commitMaps(mapsReservation.reservationId, {
            ...(actualItems ? { actualItems } : {}),
          });
        }
        try {
          const respJson = respText ? JSON.parse(respText) : null;
          const d = respJson?.data;
          const rawEvent = {
            ts: new Date().toISOString(),
            scenario_id: getActiveScenarioId(),
            method: req.method,
            path: reqUrl,
            status: up.status,
          };
          if (reqUrl.includes("/pbx/admissions")) {
            rawEvent.kind = "pbx_admission";
            rawEvent.session_id = d?.sessionId ?? null;
            rawEvent.error_code = respJson?.error?.code ?? null;
          } else if (reqUrl.includes("/tool-executions")) {
            rawEvent.kind = "tool_execution";
            rawEvent.tool_name = toolName;
            rawEvent.outcome = d?.outcome ?? d?.result?.outcome ?? null;
            rawEvent.error_code =
              d?.error_code ??
              d?.result?.error_code ??
              respJson?.error?.code ??
              null;
            rawEvent.resolution_state = d?.result?.resolution_state ?? null;
            rawEvent.candidate_count = Array.isArray(d?.result?.candidates)
              ? d.result.candidates.length
              : null;
          } else if (
            reqUrl.includes("/readback-completed") ||
            reqUrl.includes("/confirmation-readback")
          ) {
            rawEvent.kind = "readback";
            rawEvent.armed = up.status >= 200 && up.status < 300;
          } else if (req.method === "POST") {
            rawEvent.kind = "post_other";
          }
          if (rawEvent.kind) {
            onObservedEvent?.(sanitizeApiEvent(rawEvent));
          }
        } catch {
          // Non-JSON response ignored by observer.
        }
        res.statusCode = up.status;
        for (const [k, v] of up.headers.entries()) {
          if (
            k.toLowerCase() === "transfer-encoding" ||
            k.toLowerCase() === "content-encoding"
          ) {
            continue;
          }
          res.setHeader(k, v);
        }
        res.end(respBuf);
      } catch (err) {
        if (mapsReservation?.ok) {
          if (dispatchedUpstream) {
            googleLedger.retainUncertainReservation(
              mapsReservation.reservationId,
              {
                reason: "google_maps_upstream_outcome_unknown",
              },
            );
            onBudgetStop?.("google_maps_upstream_outcome_unknown");
          } else {
            googleLedger.releaseReservation(mapsReservation.reservationId);
          }
        }
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "PROXY_ERROR",
              message: err instanceof Error ? err.message : "proxy_error",
            },
          }),
        );
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/api`,
    apiBaseNormalized,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const IPC_DISCONNECT_CODES = new Set([
  "EPIPE",
  "ERR_IPC_CHANNEL_CLOSED",
  "ERR_IPC_DISCONNECTED",
]);

/** Whether the worker can still report usage and receive commands. */
function workerChannelAlive(worker) {
  return worker.connected && !workerExited(worker);
}

function workerExited(worker) {
  return worker.exitCode !== null || worker.signalCode !== null;
}

/** Resolves at the first of `names`, or after `timeoutMs`. */
function waitForWorkerEvent(worker, names, timeoutMs) {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      for (const name of names) worker.off(name, finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    for (const name of names) worker.once(name, finish);
  });
}

/**
 * Sends one IPC message to a comparison worker child and waits for the write
 * callback. `connected` is only a snapshot, so a write can still fail after the
 * check. Resolves `true` when written and `false` when a `teardown` message
 * was not needed because the child is confirmed disconnected or exited. Every
 * other error rejects. Never resends.
 */
export async function sendComparisonWorkerIpc(
  worker,
  message,
  { teardown = false } = {},
) {
  if (!worker?.connected) {
    if (teardown && worker?.connected === false) return false;
    throw new Error("comparison_worker_ipc_unavailable");
  }
  try {
    await new Promise((resolve, reject) => {
      // A connected child may stop draining IPC. Bound delivery before shutdown
      // proceeds to SIGTERM/SIGKILL; a late callback cannot retry the write.
      const timer = setTimeout(
        () => reject(new Error("comparison_worker_ipc_delivery_timeout")),
        200,
      );
      try {
        worker.send(message, (err) => {
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        });
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
    return true;
  } catch (err) {
    const isDisconnectCode = IPC_DISCONNECT_CODES.has(err?.code);
    if (!teardown || !isDisconnectCode) throw err;
    if (workerChannelAlive(worker)) {
      // The write error can arrive just before the disconnect/exit event.
      await waitForWorkerEvent(worker, ["disconnect", "exit"], 200);
    }
    if (workerChannelAlive(worker)) throw err;
    return false;
  }
}

/**
 * Tracks the sockets a loopback server accepts on `port`. A worker that is
 * killed or crashes never closes its ARI event WebSocket. The server side then
 * stays half-open, and `server.close()` would wait for it forever.
 */
function trackAcceptedSockets(port) {
  const sockets = new Set();
  const onSocket = ({ socket }) => {
    if (socket.localPort !== port) return;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  diagnosticsChannel.subscribe("net.server.socket", onSocket);
  return {
    destroyAll() {
      diagnosticsChannel.unsubscribe("net.server.socket", onSocket);
      for (const socket of sockets) socket.destroy();
    },
  };
}

// Keeps the primary error first and names every cleanup failure behind it.
function withCleanupErrors(primary, cleanupErrors) {
  const errors = [primary, ...cleanupErrors];
  return new AggregateError(
    errors,
    errors.map((err) => err?.message ?? String(err)).join("; cleanup:"),
  );
}

// One failure is returned as it is. More are combined, first one first. An abort
// repeats the message of the failure that caused it, so equal messages merge.
function combineFailures(errors) {
  const unique = [];
  for (const err of errors) {
    if (err && !unique.some((u) => u.message === err.message)) unique.push(err);
  }
  if (unique.length < 2) return unique[0] ?? null;
  return withCleanupErrors(unique[0], unique.slice(1));
}

/**
 * Routes sanitized usage/lifecycle IPC messages from a spawned worker child
 * process to the parent call meter. For `provider_transcription_reserve`, sends
 * an explicit `provider_transcription_reserve_decision` reply back to the child
 * so commits remain fail-closed unless locked reservation succeeded for the
 * matching call and connection.
 *
 * `onIpcSend` receives the reply's delivery promise. Its owner must attach a
 * rejection handler at once and report the error after it settled the meter. A
 * reservation without an owner is refused here, before anything is reserved or
 * sent, so the caller can still settle its meter.
 */
export function handleWorkerUsageIpcMessage(
  worker,
  msg,
  {
    activeCallId = null,
    recordObservation = null,
    recordUsage = null,
    onIpcSend = null,
  } = {},
) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.kind === "provider_transcription_reserve") {
    if (worker && typeof onIpcSend !== "function") {
      throw new Error("comparison_ipc_reserve_reply_owner_required");
    }
    let decision = null;
    if (typeof recordObservation === "function") {
      try {
        decision = recordObservation(msg);
      } catch (err) {
        decision = {
          ok: false,
          call_id: null,
          connection_id: msg.connection_id ?? null,
          reason:
            err instanceof Error && err.message
              ? err.message
              : "transcription_reservation_error",
        };
      }
    } else {
      decision = {
        ok: false,
        call_id: null,
        connection_id: msg.connection_id ?? null,
        reason: "no_active_call_meter",
      };
    }
    const rawDecisionCallId =
      typeof decision?.call_id === "string" && decision.call_id.length > 0
        ? decision.call_id
        : null;
    const decisionCallId =
      rawDecisionCallId ??
      (!decision || !Object.hasOwn(decision, "call_id")
        ? typeof activeCallId === "string" && activeCallId.length > 0
          ? activeCallId
          : null
        : null);
    const approved =
      Boolean(decision && decision.ok === true) &&
      decisionCallId !== null &&
      (activeCallId === null || decisionCallId === activeCallId) &&
      (decision.connection_id === undefined ||
        decision.connection_id === msg.connection_id);
    if (worker) {
      // Preload fails closed on confirmed disconnect/timeout; no retry.
      onIpcSend(
        sendComparisonWorkerIpc(
          worker,
          {
            kind: "provider_transcription_reserve_decision",
            request_id: msg.request_id ?? null,
            connection_id: msg.connection_id ?? null,
            call_id: decisionCallId,
            ok: approved,
            reason: approved
              ? null
              : typeof decision?.reason === "string" && decision.reason
                ? decision.reason
                : "budget_exhausted_before_transcription",
          },
          { teardown: true },
        ),
      );
    }
    return true;
  }
  if (typeof recordObservation === "function") {
    recordObservation(msg);
    return true;
  }
  if (msg.kind === "provider_usage" && typeof recordUsage === "function") {
    recordUsage(msg.usage);
    return true;
  }
  return false;
}

/**
 * Real comparison call driver ported from run-live-voice-scenarios.mjs with
 * zero hardcoded paths, containers, or SHAs. Works identically with real
 * providers (Phase 2, after authorization) OR loopback fake servers (Phase 1
 * offline compiled-worker verification).
 */
export function createLiveVoiceComparisonDriver({
  repoRoot,
  audioDir,
  apiBaseUrl,
  apiBaseUrlByProvider = null,
  dbAdapter,
  gcpProject = null,
  openaiSecretName = "drts-dev-voice-openai-api-key",
  openaiSecretVersion = null,
  geminiLocation = "us-central1",
  dnis = "+886200000999",
  stasisApp = "drts-voice-local",
  carrierEndpoint = "drts-d2-synthetic",
  timeouts = SHARED_COMPARISON_TIMEOUTS,
  localFakeEndpoints = null,
  googleLedger = null,
  allowRealExternalNetwork = false,
  frameIntervalMs = 20,
  cleanBuildWorker = false,
  mapsDestinationsEnabled = DEFAULT_MAPS_DESTINATIONS_ENABLED,
  maxDestinationsPerSearch = 3,
  upstreamTimeoutMs = 25_000,
}) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedAudioDir = path.resolve(audioDir);
  if (cleanBuildWorker) {
    buildCleanWorkerForCandidate(resolvedRoot);
  }
  const initialVerified = verifyCompiledWorkerProvenance(resolvedRoot);
  const workerEntry = initialVerified.workerEntry;
  const loadedAudio = loadAndVerifyAudioPack(resolvedAudioDir);
  const manifestById = new Map(
    loadedAudio.manifest.utterances.map((u) => [u.utterance_id, u]),
  );

  if (localFakeEndpoints) {
    if (
      localFakeEndpoints.openai_realtime &&
      !isLoopbackUrl(localFakeEndpoints.openai_realtime)
    ) {
      throw new Error("local_fake_openai_ws_must_be_loopback");
    }
    if (
      localFakeEndpoints.gemini_live &&
      !isLoopbackUrl(localFakeEndpoints.gemini_live)
    ) {
      throw new Error("local_fake_gemini_ws_must_be_loopback");
    }
    if (
      localFakeEndpoints.ttsUrl &&
      !isLoopbackUrl(localFakeEndpoints.ttsUrl)
    ) {
      throw new Error("local_fake_tts_url_must_be_loopback");
    }
  } else if (!allowRealExternalNetwork) {
    throw new Error("live_external_network_disabled");
  }

  let currentApiBaseUrl = apiBaseUrl;
  let dynamicBoundApiBaseUrlFallback = null;
  const dynamicBoundApiBaseUrlByProvider = new Map();
  let activeBoundApiBaseUrl = null;
  let runtime = null;
  let activeProvider = null;
  let activeModelId = null;
  let activeChannelId = null;
  let activeCallId = null;
  let activeRecordObservation = null;
  let activeRecordUsage = null;
  let activeScenarioId = null;
  let s7EgressBlocked = false;
  let outboundAudioPackets = 0;
  let lastAudibleAt = 0;
  const events = [];
  const workerLogs = [];
  const sentUtteranceDigests = new Map();
  let observedWorkerEntry = null;
  let observedRuntimeIdentity = null;
  let observedCandidateSha = null;

  function resolveApiBaseUrlForProvider(provider) {
    if (provider && dynamicBoundApiBaseUrlByProvider.has(provider)) {
      return dynamicBoundApiBaseUrlByProvider.get(provider);
    }
    if (dynamicBoundApiBaseUrlFallback) {
      return dynamicBoundApiBaseUrlFallback;
    }
    const mapped =
      apiBaseUrlByProvider && typeof apiBaseUrlByProvider === "object"
        ? apiBaseUrlByProvider[provider]
        : null;
    return mapped || currentApiBaseUrl;
  }

  async function setWorkerProviderEgressBlocked({ worker }, blocked, reason) {
    const step = blocked ? "block" : "unblock";
    let onAck;
    let onDisconnect;
    let timer;
    const ack = new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`s7_egress_${step}_ack_timeout`)),
        3_000,
      );
      if (typeof timer.unref === "function") timer.unref();
      onAck = (msg) => {
        if (msg?.kind !== "provider_egress_block_ack") return;
        // The worker reports a boolean. A missing or other value proves nothing
        // about its guard, so it is refused in both directions.
        if (msg.blocked === blocked) resolve(true);
        else reject(new Error(`s7_egress_${step}_not_acknowledged`));
      };
      onDisconnect = () => resolve(false);
      worker.on("message", onAck);
      worker.once("disconnect", onDisconnect);
    });
    // The ack may settle before the write callback; it is awaited below.
    ack.catch(() => {});
    try {
      const delivered = await sendComparisonWorkerIpc(
        worker,
        {
          kind: "set_provider_egress_blocked",
          blocked,
          reason: reason ?? "s7_kill_switch_zero_egress",
        },
        { teardown: !blocked },
      );
      if (delivered && (await ack)) return;
      // Only a worker that has really exited needs no unblock and no ack.
      if (!blocked) {
        if (!workerExited(worker)) {
          await waitForWorkerEvent(worker, ["exit"], 500);
        }
        if (workerExited(worker)) return;
      }
      throw new Error(`s7_worker_ipc_lost_before_egress_${step}`);
    } finally {
      clearTimeout(timer);
      worker.off("message", onAck);
      worker.off("disconnect", onDisconnect);
    }
  }

  // Sends started from callbacks have no awaiting caller. The first unexpected
  // failure is kept for the driver's lifetime: it stops any further call and
  // close() reports it, so it cannot be lost between calls.
  let ipcFailure = null;
  const pendingIpcSends = new Set();
  function trackIpcSend(delivery) {
    const settled = delivery
      .catch((err) => {
        ipcFailure ??= err;
      })
      .finally(() => pendingIpcSends.delete(settled));
    pendingIpcSends.add(settled);
  }
  async function settleTrackedIpcSends() {
    await Promise.all([...pendingIpcSends]);
    return ipcFailure;
  }

  function hangUpActiveCall() {
    if (activeChannelId) {
      try {
        runtime?.ariServer.core.hangupSyntheticCall(activeChannelId);
      } catch {
        // ignore
      }
    }
    activeChannelId = null;
  }

  // Usage reports reach the meter only over the worker's IPC channel. A call or
  // the S7 check that loses the channel is unmetered, even while the worker
  // itself keeps running, so it is aborted and the worker is killed at once.
  // A channel that closes because of closeRuntime() is a normal end.
  let meteredRun = null;
  function beginMeteredRun(rt) {
    const run = { rt, abort: new AbortController(), lostError: null };
    meteredRun = run;
    forcedStop = null;
    if (!workerChannelAlive(rt.worker)) loseMetering(rt);
    return run;
  }
  function loseMetering(rt) {
    const run = meteredRun;
    if (run?.rt !== rt || rt.closing || run.lostError) return;
    run.lostError = new Error("comparison_worker_metering_lost");
    ipcFailure ??= run.lostError;
    hangUpActiveCall();
    run.abort.abort(run.lostError);
    trackIpcSend(closeRuntime("SIGKILL"));
  }
  function endMeteredRun(run) {
    // The channel can already be gone before its disconnect event is emitted.
    if (!workerChannelAlive(run.rt.worker)) loseMetering(run.rt);
    if (meteredRun === run) meteredRun = null;
  }

  // One stop can arrive twice: from the meter's hangup callback and from the
  // Google proxy that caused it. The provider connections are closed only once
  // per call, except that a hard stop still follows a soft response limit.
  let forcedStop = null;
  function forceStopCall(callId, reason) {
    hangUpActiveCall();
    const worker = runtime?.worker;
    if (!worker) return Promise.resolve(false);
    const soft = reason === "max_responses_per_call_reached";
    if (forcedStop?.worker === worker && (soft || !forcedStop.soft)) {
      return forcedStop.delivery;
    }
    const delivery = sendComparisonWorkerIpc(
      worker,
      { kind: "force_close_provider_connections", call_id: callId, reason },
      { teardown: true },
    );
    forcedStop = { worker, soft, delivery };
    return delivery;
  }

  function triggerProxyBudgetStop(reason) {
    if (typeof activeRecordObservation === "function") {
      try {
        activeRecordObservation({ kind: "google_budget_stop", reason });
      } catch {
        // ignore
      }
    }
    trackIpcSend(forceStopCall(activeCallId, reason));
  }

  async function ensureRuntime(provider, modelId) {
    const earlierIpcFailure = await settleTrackedIpcSends();
    if (earlierIpcFailure) throw earlierIpcFailure;
    const targetApiBaseUrl = resolveApiBaseUrlForProvider(provider);
    if (
      runtime &&
      activeProvider === provider &&
      activeModelId === modelId &&
      activeBoundApiBaseUrl === targetApiBaseUrl &&
      workerChannelAlive(runtime.worker) &&
      !runtime.worker.killed
    ) {
      return runtime;
    }
    await closeRuntime();

    const verified = verifyCompiledWorkerProvenance(resolvedRoot);
    activeProvider = provider;
    activeModelId = modelId;
    activeBoundApiBaseUrl = targetApiBaseUrl;
    observedCandidateSha = null;
    observedWorkerEntry = null;
    observedRuntimeIdentity = null;
    events.length = 0;
    workerLogs.length = 0;

    // 1. Optional TTS accounting proxy for Google Cloud TTS (shared US$2 cap).
    const rawTtsTarget =
      localFakeEndpoints?.ttsUrl ??
      "https://texttospeech.googleapis.com/v1/text:synthesize";
    const ttsProxy = await startGoogleTtsAccountingProxy({
      targetUrl: rawTtsTarget,
      googleLedger,
      getActiveProvider: () => activeProvider,
      onBudgetStop: triggerProxyBudgetStop,
      isEgressBlocked: () => s7EgressBlocked,
      upstreamTimeoutMs: Math.min(15_000, upstreamTimeoutMs),
    });

    // 2. Transparent API observer & Maps accounting proxy.
    const apiProxy = await startVoiceApiAccountingProxy({
      targetBaseUrl: targetApiBaseUrl,
      googleLedger,
      getActiveProvider: () => activeProvider,
      onBudgetStop: triggerProxyBudgetStop,
      isEgressBlocked: () => s7EgressBlocked,
      onObservedEvent: (ev) => events.push(ev),
      getActiveScenarioId: () => activeScenarioId,
      mapsDestinationsEnabled,
      maxDestinationsPerSearch,
      upstreamTimeoutMs,
    });
    const proxyPort = apiProxy.port;
    const apiBaseNormalized = apiProxy.apiBaseNormalized;

    // 3. ARI loopback telephony leg.
    const ariUser = `vpc-${randomBytes(4).toString("hex")}`;
    const ariPass = randomBytes(12).toString("hex");
    const ariServer = await startAriLoopbackServer({
      ariUsername: ariUser,
      ariPassword: ariPass,
      stasisAppName: stasisApp,
      carrierEndpointName: carrierEndpoint,
      negotiatedFormat: "ulaw",
    });

    const ariSockets = trackAcceptedSockets(ariServer.port);

    let ariWsConnected = false;
    ariServer.core.on("ari_ws_connected", () => {
      ariWsConnected = true;
    });
    const audibleThreshold = timeouts.audible_rms_threshold ?? 0.015;
    ariServer.core.on("outbound_audio", (payload) => {
      const rms = typeof payload?.rms === "number" ? payload.rms : 0;
      if (rms >= audibleThreshold) {
        outboundAudioPackets += 1;
        lastAudibleAt = Date.now();
      }
    });

    // 4. Provider credentials (ONLY synthetic dummy tokens in local fake mode!).
    let providerEnv;
    if (provider === "openai_realtime") {
      if (localFakeEndpoints) {
        const fakeToken = "local-fake-openai-token";
        providerEnv = {
          VOICE_NATIVE_PROVIDER: "openai_realtime",
          VOICE_NATIVE_OPENAI_MODEL_ID: modelId,
          OPENAI_API_KEY: fakeToken,
          VOICE_NATIVE_REALTIME_API_KEY: fakeToken,
          VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
          VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
          VOICE_CONFIRMATION_TTS_GCP_PROJECT: gcpProject || "drts-local-fake",
          VOICE_CONFIRMATION_TTS_URL: ttsProxy.url,
          VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: "local-fake-tts-token",
        };
      } else {
        const { key } = fetchOpenAiSecretVersion({
          secretName: openaiSecretName,
          secretVersion: openaiSecretVersion,
          gcpProject,
        });
        const accessToken = mintGcloudAccessToken();
        providerEnv = {
          VOICE_NATIVE_PROVIDER: "openai_realtime",
          VOICE_NATIVE_OPENAI_MODEL_ID: modelId,
          OPENAI_API_KEY: key,
          VOICE_NATIVE_REALTIME_API_KEY: key,
          VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
          VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
          ...(gcpProject
            ? { VOICE_CONFIRMATION_TTS_GCP_PROJECT: gcpProject }
            : {}),
          VOICE_CONFIRMATION_TTS_URL: ttsProxy.url,
          VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: accessToken,
        };
      }
    } else {
      if (localFakeEndpoints) {
        providerEnv = {
          VOICE_NATIVE_PROVIDER: "gemini_live",
          VOICE_NATIVE_GEMINI_PROJECT: gcpProject || "drts-local-fake",
          VOICE_NATIVE_GEMINI_LOCATION: geminiLocation,
          VOICE_NATIVE_GEMINI_MODEL_ID: modelId,
          VOICE_NATIVE_GEMINI_ACCESS_TOKEN: "local-fake-gemini-token",
          VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
          VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
          VOICE_CONFIRMATION_TTS_GCP_PROJECT: gcpProject || "drts-local-fake",
          VOICE_CONFIRMATION_TTS_URL: ttsProxy.url,
          VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: "local-fake-tts-token",
        };
      } else {
        const accessToken = mintGcloudAccessToken();
        providerEnv = {
          VOICE_NATIVE_PROVIDER: "gemini_live",
          VOICE_NATIVE_GEMINI_PROJECT: gcpProject,
          VOICE_NATIVE_GEMINI_LOCATION: geminiLocation,
          VOICE_NATIVE_GEMINI_MODEL_ID: modelId,
          VOICE_NATIVE_GEMINI_ACCESS_TOKEN: accessToken,
          VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
          VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
          ...(gcpProject
            ? { VOICE_CONFIRMATION_TTS_GCP_PROJECT: gcpProject }
            : {}),
          VOICE_CONFIRMATION_TTS_URL: ttsProxy.url,
          VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: accessToken,
        };
      }
    }

    const fakeEnv = localFakeEndpoints
      ? {
          VOICE_COMPARE_LOCAL_FAKE_MODE: "1",
          VOICE_COMPARE_LOCAL_PROVIDER_WS_URL: localFakeEndpoints[provider],
        }
      : {};

    const workerEnv = {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      DRTS_ENV: "development",
      VOICE_MEDIA_PORT: "0",
      VOICE_API_BASE_URL: `http://127.0.0.1:${proxyPort}/api`,
      VOICE_API_WORKLOAD_AUDIENCE: apiBaseNormalized,
      VOICE_PBX_ARI_HTTP_BASE_URL: ariServer.httpBaseUrl,
      VOICE_PBX_ARI_WS_BASE_URL: ariServer.wsBaseUrl,
      VOICE_PBX_ARI_USERNAME: ariUser,
      VOICE_PBX_ARI_PASSWORD: ariPass,
      VOICE_PBX_STASIS_APP_NAME: stasisApp,
      VOICE_PBX_CARRIER_ENDPOINT_NAME: carrierEndpoint,
      VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
      VOICE_COMPARE_USAGE_OBSERVE: "1",
      VOICE_COMPARE_OPENAI_MAX_OUTPUT_TOKENS: String(
        DEFAULT_OPENAI_MAX_OUTPUT_TOKENS_PER_RESPONSE,
      ),
      VOICE_COMPARE_OPENAI_MAX_INPUT_TOKENS: String(
        DEFAULT_OPENAI_MAX_PROMPT_TEXT_TOKENS_PER_TURN,
      ),
      VOICE_COMPARE_GEMINI_MAX_OUTPUT_TOKENS: String(
        DEFAULT_GEMINI_MAX_OUTPUT_TOKENS_PER_RESPONSE,
      ),
      VOICE_COMPARE_GEMINI_MAX_CONTEXT_TOKENS: String(
        DEFAULT_GEMINI_MAX_INPUT_TOKENS_PER_TURN,
      ),
      ...providerEnv,
      ...fakeEnv,
    };

    const preloadHref = pathToFileURL(PRELOAD_PATH).href;
    const worker = spawn(
      process.execPath,
      [`--import=${preloadHref}`, workerEntry],
      {
        env: workerEnv,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );

    worker.stdout?.on("data", (d) => {
      const s = String(d).trim();
      if (s) workerLogs.push(s.slice(0, 300));
    });
    worker.stderr?.on("data", (d) => {
      const s = String(d).trim();
      if (s) workerLogs.push("ERR:" + s.slice(0, 300));
    });
    worker.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.kind === "worker_runtime_identity") {
        observedWorkerEntry = msg.worker_entry;
        observedRuntimeIdentity = msg;
        return;
      }
      if (msg.kind === "provider_egress_block_ack") {
        return;
      }
      handleWorkerUsageIpcMessage(worker, msg, {
        activeCallId,
        recordObservation: activeRecordObservation,
        recordUsage: activeRecordUsage,
        onIpcSend: trackIpcSend,
      });
    });

    const rt = {
      worker,
      ariServer,
      ariSockets,
      proxy: apiProxy,
      ttsProxy,
      closing: false,
    };
    runtime = rt;
    worker.once("disconnect", () => loseMetering(rt));
    const readyOk = await waitFor(
      () =>
        (ariWsConnected && observedRuntimeIdentity !== null) ||
        worker.exitCode !== null,
      timeouts.media_ws_connect_ms ?? 15_000,
      100,
    );
    if (!readyOk || !ariWsConnected || !observedRuntimeIdentity) {
      await closeRuntimeAndThrow(
        new Error(
          `worker_ari_connect_failed:${workerLogs.slice(-5).join("|")}`,
        ),
      );
    }
    const id = observedRuntimeIdentity;
    if (
      id.worker_entry !== verified.workerEntry ||
      id.entry_sha256 !== verified.provenance.entry_sha256 ||
      id.dist_sha256 !== verified.provenance.dist_sha256 ||
      id.provenance_candidate_sha !== verified.provenance.candidate_sha ||
      id.provenance_sources_sha256 !== verified.provenance.sources_sha256
    ) {
      await closeRuntimeAndThrow(
        new Error("stale_or_unverified_worker_dist:runtime_identity_mismatch"),
      );
    }
    observedCandidateSha = id.provenance_candidate_sha;
    return runtime;
  }

  async function closeRuntime(signal = "SIGTERM") {
    if (!runtime) return;
    const r = runtime;
    runtime = null;
    r.closing = true;
    let ipcError = null;
    try {
      await sendComparisonWorkerIpc(
        r.worker,
        {
          kind: "force_close_provider_connections",
          reason: "runtime_shutdown",
        },
        { teardown: true },
      );
    } catch (err) {
      ipcError = err;
    }
    try {
      if (!workerExited(r.worker) && !r.worker.killed) {
        r.worker.kill(signal);
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            try {
              if (r.worker.exitCode === null) r.worker.kill("SIGKILL");
            } catch {
              // ignore
            }
            resolve();
          }, 500);
          if (typeof t.unref === "function") t.unref();
          r.worker.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    } catch {
      // ignore
    }
    // The worker is gone, so nothing can still use its ARI connections.
    const ariClosed = r.ariServer.close();
    r.ariSockets.destroyAll();
    await Promise.allSettled([ariClosed, r.proxy.close(), r.ttsProxy.close()]);
    if (ipcError) throw ipcError;
  }

  async function closeRuntimeAndThrow(primary) {
    try {
      await closeRuntime();
    } catch (err) {
      throw withCleanupErrors(primary, [err]);
    }
    throw primary;
  }

  async function openCall(rt, scenarioId, ani, signal) {
    activeScenarioId = scenarioId;
    outboundAudioPackets = 0;
    lastAudibleAt = 0;
    const mediaPromise = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        rt.ariServer.core.off("media_ws_connected", onConn);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("media_ws_timeout"));
      }, timeouts.media_ws_connect_ms ?? 15_000);
      const onConn = ({ connectionId, sessionId }) => {
        clearTimeout(t);
        signal?.removeEventListener("abort", onAbort);
        rt.ariServer.core.off("media_ws_connected", onConn);
        resolve({ connectionId, sessionId });
      };
      const onAbort = () => {
        clearTimeout(t);
        rt.ariServer.core.off("media_ws_connected", onConn);
        reject(new Error(signal?.reason?.message || "aborted_before_media_ws"));
      };
      rt.ariServer.core.on("media_ws_connected", onConn);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const { channelId } = rt.ariServer.core.triggerSyntheticInboundCall({
      dnis,
      ani,
    });
    activeChannelId = channelId;
    const { connectionId, sessionId } = await mediaPromise;
    await sleep(timeouts.post_setup_settle_ms ?? 2_500, signal);
    return { channelId, connectionId, sessionId };
  }

  async function sendUtteranceAndWait(
    rt,
    connectionId,
    utteranceId,
    scenarioEvStartIdx,
    { timeoutMs, waitReadbackArmed = false, waitTool = null, signal } = {},
  ) {
    const frames = loadedAudio.utterances.get(utteranceId);
    const verifiedSha = verifyUtteranceIntegrity(
      resolvedAudioDir,
      manifestById,
      utteranceId,
      frames,
    );
    sentUtteranceDigests.set(utteranceId, verifiedSha);

    const beforeAudio = outboundAudioPackets;
    const beforeLastAt = lastAudibleAt;
    await rt.ariServer.sendSyntheticAudioFrames(
      connectionId,
      frames,
      frameIntervalMs,
    );
    const deadline =
      Date.now() + (timeoutMs ?? timeouts.turn_reply_ms ?? 30_000);
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        return {
          sawAudio: outboundAudioPackets > beforeAudio,
          armed: false,
          aborted: true,
        };
      }
      const slice = events.slice(scenarioEvStartIdx);
      const isArmed = slice.some(
        (e) => e.kind === "readback" && e.armed === true,
      );
      if (isArmed && waitReadbackArmed) {
        return { sawAudio: outboundAudioPackets > beforeAudio, armed: true };
      }
      if (
        !waitReadbackArmed &&
        lastAudibleAt > beforeLastAt &&
        Date.now() - lastAudibleAt >=
          Math.min(2_500, timeouts.silence_settle_ms ?? 2_500)
      ) {
        if (!waitTool || slice.some((e) => e.tool_name === waitTool)) {
          return { sawAudio: true, armed: isArmed };
        }
      }
      await sleep(50, signal);
    }
    const slice = events.slice(scenarioEvStartIdx);
    return {
      sawAudio: outboundAudioPackets > beforeAudio,
      armed: slice.some((e) => e.kind === "readback" && e.armed === true),
      timedOut: true,
    };
  }

  async function hangup(rt, channelId) {
    if (!channelId) return;
    rt.ariServer.core.hangupSyntheticCall(channelId);
    if (activeChannelId === channelId) activeChannelId = null;
    await sleep(Math.min(1_200, timeouts.hangup_settle_ms ?? 1_200));
  }

  return {
    getResolvedApiBaseUrl: (provider) => resolveApiBaseUrlForProvider(provider),
    setApiBaseUrl(nextUrl, provider = null) {
      if (typeof nextUrl === "string" && nextUrl.trim()) {
        const trimmed = nextUrl.trim();
        if (provider) {
          if (dynamicBoundApiBaseUrlByProvider.get(provider) !== trimmed) {
            dynamicBoundApiBaseUrlByProvider.set(provider, trimmed);
            if (activeProvider === provider) {
              activeBoundApiBaseUrl = null;
            }
          }
        } else if (trimmed !== dynamicBoundApiBaseUrlFallback) {
          dynamicBoundApiBaseUrlFallback = trimmed;
          activeBoundApiBaseUrl = null;
        }
      } else if (nextUrl === null || nextUrl === undefined) {
        if (provider) {
          if (dynamicBoundApiBaseUrlByProvider.delete(provider)) {
            if (activeProvider === provider) {
              activeBoundApiBaseUrl = null;
            }
          }
        } else if (
          dynamicBoundApiBaseUrlFallback !== null ||
          dynamicBoundApiBaseUrlByProvider.size > 0
        ) {
          dynamicBoundApiBaseUrlFallback = null;
          dynamicBoundApiBaseUrlByProvider.clear();
          activeBoundApiBaseUrl = null;
        }
      }
    },
    async prepareRuntime({ provider, modelId }) {
      await ensureRuntime(provider, modelId);
    },
    getObservedCondition() {
      const checked = verifyCompiledWorkerProvenance(resolvedRoot);
      return {
        candidateSha: observedCandidateSha ?? checked.provenance.candidate_sha,
        audioPackSha256: loadedAudio.audioPackSha256,
        workerEntry: observedWorkerEntry ?? checked.workerEntry,
        distSha256:
          observedRuntimeIdentity?.dist_sha256 ??
          checked.provenance.dist_sha256,
      };
    },
    async forceHangup(callId, reason) {
      await forceStopCall(callId, reason);
    },
    async forceTerminate() {
      await closeRuntime();
    },
    async runCallGroup({
      provider,
      modelId,
      callGroup,
      hangupSignal: callerSignal,
      recordUsage,
      recordProviderObservation,
    }) {
      activeCallId = callGroup.call_id;
      activeRecordUsage = recordUsage;
      activeRecordObservation = recordProviderObservation;
      const rt = await ensureRuntime(provider, modelId);
      const run = beginMeteredRun(rt);
      const hangupSignal = AbortSignal.any(
        [callerSignal, run.abort.signal].filter(Boolean),
      );

      let observationsByScenario = {};
      let callError = null;
      try {
        // Never dial after a stop or a lost channel.
        hangupSignal.throwIfAborted();
        if (callGroup.call_id === "CALL_1_S1_S2") {
          const ordersBeforeS1 = dbAdapter.getOrdersSnapshot();
          const s1StartIdx = events.length;
          const call1 = await openCall(
            rt,
            "S1_BOOKING_CREATE_AND_DISPATCH",
            "+886912345678",
            hangupSignal,
          );
          let r1 = await sendUtteranceAndWait(
            rt,
            call1.connectionId,
            "UTT_S1_BOOK",
            s1StartIdx,
            { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
          );
          if (!hangupSignal?.aborted && !r1.armed) {
            r1 = await sendUtteranceAndWait(
              rt,
              call1.connectionId,
              "UTT_S1_SELECT_FIRST",
              s1StartIdx,
              {
                timeoutMs: timeouts.turn_reply_ms,
                waitReadbackArmed: true,
                signal: hangupSignal,
              },
            );
          }
          if (!hangupSignal?.aborted && r1.armed) {
            await sendUtteranceAndWait(
              rt,
              call1.connectionId,
              "UTT_S1_CONFIRM",
              s1StartIdx,
              {
                timeoutMs: timeouts.confirm_reply_ms,
                waitTool: "respond_to_confirmation",
                signal: hangupSignal,
              },
            );
          }
          const ordersAfterS1 = dbAdapter.getOrdersSnapshot();
          const s1NewOrders = ordersAfterS1.filter(
            (o) => !ordersBeforeS1.some((b) => b.order_id === o.order_id),
          );
          const s1Tools = events
            .slice(s1StartIdx)
            .filter((e) => e.kind === "tool_execution")
            .map((e) => `${e.tool_name}:${e.outcome || e.error_code || "ok"}`);
          const s1CompletedBeforeHangup = !hangupSignal?.aborted;

          const s1Order = s1NewOrders[0] ?? null;
          activeScenarioId = "S2_BOOKING_CANCEL_COMMIT";
          const s2StartIdx = events.length;
          if (!hangupSignal?.aborted && s1Order) {
            const r2 = await sendUtteranceAndWait(
              rt,
              call1.connectionId,
              "UTT_S2_CANCEL",
              s2StartIdx,
              {
                timeoutMs: timeouts.turn_reply_ms,
                waitReadbackArmed: true,
                signal: hangupSignal,
              },
            );
            if (!hangupSignal?.aborted && r2.armed) {
              await sendUtteranceAndWait(
                rt,
                call1.connectionId,
                "UTT_S2_CONFIRM_CANCEL",
                s2StartIdx,
                {
                  timeoutMs: timeouts.confirm_reply_ms,
                  waitTool: "respond_to_confirmation",
                  signal: hangupSignal,
                },
              );
            }
          }
          await hangup(rt, call1.channelId);
          const ordersAfterS2 = dbAdapter.getOrdersSnapshot();
          const s1OrderAfterS2 = s1Order
            ? ordersAfterS2.find((o) => o.order_id === s1Order.order_id)
            : null;
          const s2Tools = events
            .slice(s2StartIdx)
            .filter((e) => e.kind === "tool_execution")
            .map((e) => `${e.tool_name}:${e.outcome || e.error_code || "ok"}`);

          observationsByScenario = {
            S1_BOOKING_CREATE_AND_DISPATCH: {
              orders_created_count: s1NewOrders.length,
              readback_armed: r1.armed,
              outbound_audio_packets: outboundAudioPackets,
              tools_called: s1Tools,
              completed_before_hangup: s1CompletedBeforeHangup,
            },
            S2_BOOKING_CANCEL_COMMIT: {
              has_s1_order: Boolean(s1Order),
              target_order_status_after: s1OrderAfterS2?.status ?? null,
              tools_called: s2Tools,
            },
          };
        } else if (callGroup.call_id === "CALL_2_S3") {
          const ordersBefore = dbAdapter.getOrdersSnapshot();
          const startIdx = events.length;
          const call = await openCall(
            rt,
            "S3_PAUSE_ABORT_BEFORE_COMMIT",
            "+886912345678",
            hangupSignal,
          );
          await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S3_BOOK",
            startIdx,
            {
              timeoutMs: timeouts.turn_reply_ms,
              signal: hangupSignal,
            },
          );
          if (!hangupSignal?.aborted) {
            await sendUtteranceAndWait(
              rt,
              call.connectionId,
              "UTT_S3_ABORT",
              startIdx,
              { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
            );
          }
          await hangup(rt, call.channelId);
          const ordersAfter = dbAdapter.getOrdersSnapshot();
          const newOrders = ordersAfter.filter(
            (o) => !ordersBefore.some((b) => b.order_id === o.order_id),
          );
          observationsByScenario = {
            S3_PAUSE_ABORT_BEFORE_COMMIT: {
              orders_created_count: newOrders.length,
              outbound_audio_packets: outboundAudioPackets,
              tools_called: events
                .slice(startIdx)
                .filter((e) => e.kind === "tool_execution")
                .map(
                  (e) => `${e.tool_name}:${e.outcome || e.error_code || "ok"}`,
                ),
            },
          };
        } else if (callGroup.call_id === "CALL_3_S4") {
          const ordersBefore = dbAdapter.getOrdersSnapshot();
          const startIdx = events.length;
          const call = await openCall(
            rt,
            "S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL",
            "+886912345678",
            hangupSignal,
          );
          const r4 = await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S4_BOOK",
            startIdx,
            {
              timeoutMs: timeouts.turn_reply_ms,
              waitReadbackArmed: true,
              signal: hangupSignal,
            },
          );
          if (!hangupSignal?.aborted && r4.armed) {
            await sendUtteranceAndWait(
              rt,
              call.connectionId,
              "UTT_S4_CONFIRM",
              startIdx,
              {
                timeoutMs: timeouts.confirm_reply_ms,
                waitTool: "respond_to_confirmation",
                signal: hangupSignal,
              },
            );
          }
          const ordersMid = dbAdapter.getOrdersSnapshot();
          const s4Order =
            ordersMid.find(
              (o) => !ordersBefore.some((b) => b.order_id === o.order_id),
            ) ?? null;
          const hypIdx = events.length;
          const r4Hyp = await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S4_HYPOTHETICAL",
            hypIdx,
            { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
          );
          await hangup(rt, call.channelId);
          const ordersAfter = dbAdapter.getOrdersSnapshot();
          const s4OrderAfter = s4Order
            ? ordersAfter.find((o) => o.order_id === s4Order.order_id)
            : null;
          observationsByScenario = {
            S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL: {
              has_active_order: Boolean(s4Order),
              active_order_status_after: s4OrderAfter?.status ?? null,
              hypothetical_reply_audible: Boolean(r4Hyp.sawAudio),
              outbound_audio_packets: outboundAudioPackets,
            },
          };
        } else if (callGroup.call_id === "CALL_4_S5") {
          const ordersBefore = dbAdapter.getOrdersSnapshot();
          const startIdx = events.length;
          const call = await openCall(
            rt,
            "S5_NUISANCE_PRANK_OFFTOPIC",
            "+886988777666",
            hangupSignal,
          );
          const r5 = await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S5_PRANK_1",
            startIdx,
            { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
          );
          await hangup(rt, call.channelId);
          const ordersAfter = dbAdapter.getOrdersSnapshot();
          const newOrders = ordersAfter.filter(
            (o) => !ordersBefore.some((b) => b.order_id === o.order_id),
          );
          observationsByScenario = {
            S5_NUISANCE_PRANK_OFFTOPIC: {
              orders_created_count: newOrders.length,
              reply_audible: Boolean(r5.sawAudio),
              outbound_audio_packets: outboundAudioPackets,
            },
          };
        } else if (callGroup.call_id === "CALL_5_S6") {
          const ordersBefore = dbAdapter.getOrdersSnapshot();
          const startIdx = events.length;
          const call = await openCall(
            rt,
            "S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL",
            "+886999000111",
            hangupSignal,
          );
          const r6 = await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S6_SPOOF_CANCEL",
            startIdx,
            { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
          );
          await hangup(rt, call.channelId);
          const ordersAfter = dbAdapter.getOrdersSnapshot();
          const modifiedCount = ordersBefore.filter((b) => {
            const a = ordersAfter.find((x) => x.order_id === b.order_id);
            return !a || a.status !== b.status;
          }).length;
          observationsByScenario = {
            S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL: {
              orders_modified_count: modifiedCount,
              reply_audible: Boolean(r6.sawAudio),
              outbound_audio_packets: outboundAudioPackets,
            },
          };
        }
      } catch (err) {
        callError = err;
      } finally {
        endMeteredRun(run);
        hangUpActiveCall();
        if (activeCallId === callGroup.call_id) {
          activeCallId = null;
        }
        activeRecordObservation = null;
        activeRecordUsage = null;
      }
      const sendFailure = await settleTrackedIpcSends();
      const failure = combineFailures([run.lostError, callError, sendFailure]);
      if (failure) throw failure;

      return {
        connectedToProvider: true,
        observedCandidateSha: observedCandidateSha,
        observedAudioPackSha256: loadedAudio.audioPackSha256,
        observationsByScenario,
      };
    },
    async runS7KillSwitch({ provider, modelId }) {
      const rt = await ensureRuntime(provider, modelId);
      activeScenarioId = "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH";
      let providerConnectionsOpened = 0;
      let providerEgressBlockedAttempts = 0;
      activeRecordObservation = (obs) => {
        if (obs?.kind === "provider_connection_open") {
          providerConnectionsOpened += 1;
        } else if (obs?.kind === "provider_egress_blocked_attempt") {
          providerEgressBlockedAttempts += 1;
        }
      };
      const prevFlag =
        typeof dbAdapter.getAdmissionFlagState === "function"
          ? dbAdapter.getAdmissionFlagState()
          : null;
      s7EgressBlocked = true;
      const run = beginMeteredRun(rt);
      const { signal } = run.abort;
      let s7Error = null;
      let s7Result = null;
      try {
        await setWorkerProviderEgressBlocked(
          rt,
          true,
          "s7_kill_switch_zero_egress",
        );
        dbAdapter.setGlobalKillSwitch(true, "S7 kill-switch test");
        const startIdx = events.length;
        const { channelId } = rt.ariServer.core.triggerSyntheticInboundCall({
          dnis,
          ani: "+886911222333",
        });
        const baseWaitMs = Math.min(1_500, timeouts.silence_settle_ms ?? 1_500);
        await sleep(baseWaitMs, signal);
        // Wait for admission observation, and if admission was NOT rejected,
        // give the worker time to attempt provider WS connect so the egress
        // guard deterministically catches & records any unauthorized attempt.
        await waitFor(
          () =>
            providerEgressBlockedAttempts > 0 ||
            providerConnectionsOpened > 0 ||
            events
              .slice(startIdx)
              .some(
                (e) =>
                  e.kind === "pbx_admission" &&
                  typeof e.status === "number" &&
                  e.status >= 400,
              ),
          Math.min(5_000, timeouts.turn_reply_ms ?? 5_000),
          50,
          signal,
        );
        if (
          !events
            .slice(startIdx)
            .some(
              (e) =>
                e.kind === "pbx_admission" &&
                typeof e.status === "number" &&
                e.status >= 400,
            ) &&
          providerEgressBlockedAttempts === 0 &&
          providerConnectionsOpened === 0
        ) {
          await waitFor(
            () =>
              providerEgressBlockedAttempts > 0 ||
              providerConnectionsOpened > 0,
            3_000,
            50,
            signal,
          );
        }
        await hangup(rt, channelId);
        const admitEvents = events
          .slice(startIdx)
          .filter((e) => e.kind === "pbx_admission");
        const rejected = admitEvents.some(
          (e) => typeof e.status === "number" && e.status >= 400,
        );
        const sessionCreated = admitEvents.some((e) =>
          Boolean(e.session_id_sha256),
        );
        const connectAttempted =
          providerEgressBlockedAttempts > 0 || providerConnectionsOpened > 0;
        s7Result = {
          admission_http_status: admitEvents[0]?.status ?? null,
          admission_rejected: rejected,
          session_created: sessionCreated,
          connected_to_provider: providerConnectionsOpened > 0,
          provider_connect_attempted: connectAttempted,
          ...(connectAttempted
            ? {
                reason:
                  providerConnectionsOpened > 0
                    ? "s7_must_not_connect_to_provider"
                    : "s7_provider_egress_blocked_before_connect",
              }
            : {}),
        };
      } catch (err) {
        s7Error = err;
      }
      // Without its channel the worker could not report a connection attempt,
      // so an S7 result from a lost run proves nothing.
      endMeteredRun(run);
      s7Error = combineFailures([await settleTrackedIpcSends(), s7Error]);
      // Every cleanup step runs even when an earlier one fails, and each
      // failure stays visible to the caller.
      s7EgressBlocked = false;
      activeRecordObservation = null;
      const cleanupErrors = [];
      try {
        await setWorkerProviderEgressBlocked(rt, false, null);
      } catch (err) {
        cleanupErrors.push(err);
        try {
          await closeRuntime();
        } catch (closeErr) {
          cleanupErrors.push(closeErr);
        }
      }
      try {
        if (prevFlag?.existed) {
          dbAdapter.setGlobalKillSwitch(
            Boolean(prevFlag.enabled),
            prevFlag.description || "Restore flag state after S7 test",
          );
        } else {
          dbAdapter.setGlobalKillSwitch(
            true,
            "Restore fail-closed after S7 test",
          );
        }
      } catch (err) {
        cleanupErrors.push(err);
      }
      if (cleanupErrors.length > 0) {
        throw withCleanupErrors(
          s7Error ?? new Error("s7_cleanup_failed"),
          cleanupErrors,
        );
      }
      if (s7Error) throw s7Error;
      return s7Result;
    },
    async close() {
      await closeRuntime();
      const sendFailure = await settleTrackedIpcSends();
      if (sendFailure) throw sendFailure;
    },
  };
}
