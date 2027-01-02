import { spawn, spawnSync } from "node:child_process";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "../../../..");

const DEFAULT_EVIDENCE_PATH = resolve(
  "/home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-3/latest-evidence.json",
);
const DEFAULT_LOG_PATH = resolve(
  "/home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-3/latest-run.log",
);
const LIVE_TEST_FILE =
  "tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts";

export const FORBIDDEN_FORMAL_ACCEPTANCE_KEYS = Object.freeze([
  "authorized_storage_and_signer",
  "role_scoped_artifact_download",
  "independent_signature_verification",
  "live_candidate_sha",
]);

export const TRACKED_NEXT_ENV_FILES = Object.freeze([
  "apps/bank-console-web/next-env.d.ts",
  "apps/tenant-console-web/next-env.d.ts",
  "apps/platform-admin-web/next-env.d.ts",
]);

export const REQUIRED_COMPILED_ARTIFACTS = Object.freeze([
  "apps/api/dist/main.js",
  "packages/contracts/dist/index.js",
  "packages/control-plane-auth/dist/index.js",
]);

export const WORKSPACE_APPS = Object.freeze([
  "apps/api",
  "apps/bank-console-web",
  "apps/tenant-console-web",
  "apps/platform-admin-web",
]);

export const EXPECTED_LIVE_CASE_TITLES = Object.freeze([
  "checks for missing evidence sessions and requires non-zero exit if any are missing without injecting identity",
  "downloads a real bank statement and requires SIGNED status and candidate SHA match",
  "rejects bank_ops_viewer from accessing bank statements with business denial and rejects forged sessions",
  "tenant invoice download/reissue via authorized metadata",
  "placard and report download via authorized metadata",
]);

const REQUIRED_SESSION_COOKIE_ENV_KEYS = Object.freeze([
  "SR_LIVE_DOC_LIVE_SESSION_COOKIE",
  "SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER",
  "SR_LIVE_DOC_TENANT_SESSION_TOKEN",
  "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
]);

const REQUIRED_ORIGIN_ENV_KEYS = Object.freeze([
  "SR_LIVE_DOC_LIVE_TARGET_ORIGIN",
  "SR_LIVE_DOC_LIVE_API_ORIGIN",
  "SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN",
  "SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN",
]);

const REQUIRED_PATH_OR_VALUE_ENV_KEYS = Object.freeze([
  "SR_LIVE_DOC_LIVE_BANK_CODE",
  "SR_LIVE_DOC_LIVE_STATEMENT_PATH",
  "SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH",
  "SR_LIVE_DOC_LIVE_PLACARD_PATH",
  "SR_LIVE_DOC_LIVE_REPORT_PATH",
  "SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH",
  "SR_LIVE_DOC_ID_TOKEN_API",
]);

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SENSITIVE_KEY_RE =
  /^(cookie|set-cookie|set_cookie|authorization|x-serverless-authorization|password|secret|private_?key|privateKeyPem|signing_?secret|invitation_?token|session_?cookie|access_?token|id_?token|token)$/i;

export function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

export function assertLoopbackOrigin(rawOrigin, label = "origin") {
  const trimmed = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
  if (!trimmed) {
    throw new Error(`${label} is required and cannot be empty.`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL: ${trimmed}`);
  }
  if (parsed.protocol !== "http:") {
    throw new Error(
      `${label} must use http:// on loopback for local acceptance, got ${parsed.protocol}`,
    );
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `${label} must target a loopback host (127.0.0.1, localhost, ::1), got ${parsed.hostname}`,
    );
  }
  return parsed.origin;
}

export function assertLoopbackDatabaseUrl(rawUrl, label = "DATABASE_URL") {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    throw new Error(`${label} is required and cannot be empty.`);
  }
  const schemeSep = trimmed.indexOf("://");
  if (schemeSep > 0) {
    const afterScheme = trimmed.slice(schemeSep + 3);
    const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
    const atIndex = authority.lastIndexOf("@");
    const hostPortSegment =
      atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
    if (hostPortSegment.includes(",")) {
      throw new Error(
        `${label} must not use multi-host connection strings for local acceptance.`,
      );
    }
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error(
      `${label} must use postgres:// or postgresql:// protocol for local acceptance, got ${parsed.protocol}`,
    );
  }

  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `${label} must target a loopback host (127.0.0.1, localhost, ::1), got ${parsed.hostname || "<empty>"}`,
    );
  }

  for (const paramName of ["host", "hostaddr"]) {
    for (const rawParam of parsed.searchParams.getAll(paramName)) {
      for (const candidate of rawParam.split(",")) {
        const host = candidate.trim().toLowerCase();
        if (host && !LOOPBACK_HOSTS.has(host)) {
          throw new Error(
            `${label} query parameter "${paramName}" must target a loopback host (127.0.0.1, localhost, ::1), got ${host}`,
          );
        }
      }
    }
  }

  return trimmed;
}

export function resolveDatabaseConfig({
  databaseUrl = "",
  noManageDb = false,
} = {}) {
  const trimmed = typeof databaseUrl === "string" ? databaseUrl.trim() : "";
  if (noManageDb && !trimmed) {
    throw new Error(
      "--no-manage-db requires DATABASE_URL to be set to a loopback PostgreSQL URL.",
    );
  }
  if (trimmed) {
    assertLoopbackDatabaseUrl(trimmed, "DATABASE_URL");
  }
  return {
    manageDb: !trimmed && !noManageDb,
    externalDbUrl: trimmed,
  };
}

export function resolveCandidateShaBinding({
  envCandidateSha = "",
  headSha,
} = {}) {
  if (!FULL_SHA_RE.test(headSha ?? "")) {
    throw new Error(
      `Invalid git HEAD SHA: "${headSha}" (expected 40-character lowercase hex).`,
    );
  }
  const requested =
    typeof envCandidateSha === "string" ? envCandidateSha.trim() : "";
  if (requested) {
    if (!FULL_SHA_RE.test(requested)) {
      throw new Error(
        `Invalid CANDIDATE_SHA: "${requested}" (expected 40-character lowercase hex matching git HEAD ${headSha}).`,
      );
    }
    if (requested !== headSha) {
      throw new Error(
        `CANDIDATE_SHA mismatch: "${requested}" does not match git HEAD "${headSha}". Refusing to run with unbound SHA.`,
      );
    }
  }
  return headSha;
}

export function parseTrackedDirtyFiles(porcelainOutput = "") {
  const files = String(porcelainOutput ?? "")
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !line.startsWith("?? "))
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
  return {
    tracked_dirty: files.length > 0,
    tracked_dirty_files: files,
  };
}

export function getTrackedDirtyState(repoRoot = REPO_ROOT) {
  const res = runCommandOrThrow(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=no"],
    { cwd: repoRoot, timeout: 10000 },
  );
  return parseTrackedDirtyFiles(res.stdout);
}

export function checkWorkspacePrerequisites(repoRoot = REPO_ROOT) {
  const issues = [];

  for (const relArtifact of REQUIRED_COMPILED_ARTIFACTS) {
    const absArtifact = join(repoRoot, relArtifact);
    if (!existsSync(absArtifact)) {
      issues.push(`missing compiled artifact: ${relArtifact}`);
    }
  }

  for (const app of WORKSPACE_APPS) {
    const appPkgPath = join(repoRoot, app, "package.json");
    if (!existsSync(appPkgPath)) {
      issues.push(`${app}: missing package.json`);
      continue;
    }
    let appPkg;
    try {
      appPkg = JSON.parse(readFileSync(appPkgPath, "utf8"));
    } catch (err) {
      issues.push(
        `${app}: unreadable package.json (${err instanceof Error ? err.message : String(err)})`,
      );
      continue;
    }
    const deps = new Set(
      Object.keys({
        ...(appPkg.dependencies ?? {}),
        ...(appPkg.devDependencies ?? {}),
      }).filter((name) => name.startsWith("@drts/")),
    );
    if (app.endsWith("-web")) {
      deps.add("next");
    }

    for (const dep of Array.from(deps).sort()) {
      const depDir = join(repoRoot, app, "node_modules", dep);
      const depPkgPath = join(depDir, "package.json");
      if (!existsSync(depPkgPath)) {
        let detail = "";
        try {
          if (lstatSync(depDir).isSymbolicLink()) {
            detail = ` (dangling symlink -> ${readlinkSync(depDir)})`;
          }
        } catch {
          // missing path, no symlink target to report
        }
        issues.push(`${app}: cannot resolve ${dep}${detail}`);
        continue;
      }
      if (dep.startsWith("@drts/")) {
        try {
          const depPkg = JSON.parse(readFileSync(depPkgPath, "utf8"));
          if (typeof depPkg.main === "string" && depPkg.main.trim()) {
            const entryPath = join(depDir, depPkg.main);
            if (!existsSync(entryPath)) {
              issues.push(
                `${app}: ${dep} missing compiled entry ${depPkg.main}`,
              );
            }
          }
        } catch (err) {
          issues.push(
            `${app}: unreadable ${dep}/package.json (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }
    }
  }

  if (issues.length > 0) {
    throw new Error(
      [
        "Workspace preflight failed before starting any service:",
        ...issues.map((item) => `- ${item}`),
        "",
        "See prerequisites in docs/04-uat/system-remediation-20260906/SR-LIVE-DOC-001.md:",
        "1. Relink apps/{api,bank-console-web,tenant-console-web,platform-admin-web}/node_modules/@drts/* inside this isolated worktree (do not modify the canonical root).",
        "2. Run: pnpm --filter @drts/contracts --filter @drts/control-plane-auth --filter @drts/api build",
      ].join("\n"),
    );
  }

  return { ok: true };
}

export function snapshotTrackedFiles(
  repoRoot = REPO_ROOT,
  relativePaths = TRACKED_NEXT_ENV_FILES,
) {
  return relativePaths.map((relativePath) => {
    const absPath = join(repoRoot, relativePath);
    if (existsSync(absPath)) {
      return {
        relativePath,
        absPath,
        existed: true,
        bytes: readFileSync(absPath),
      };
    }
    return { relativePath, absPath, existed: false, bytes: null };
  });
}

export function restoreTrackedFiles(snapshot = []) {
  const restored = [];
  for (const entry of snapshot) {
    if (!entry?.existed || !entry.bytes) {
      continue;
    }
    const needsRestore =
      !existsSync(entry.absPath) ||
      !readFileSync(entry.absPath).equals(entry.bytes);
    if (needsRestore) {
      writeFileSync(entry.absPath, entry.bytes);
      restored.push(entry.relativePath);
    }
  }
  return restored;
}

export function validateLocalAcceptanceInputs(input = {}) {
  const errors = [];
  const candidateSha =
    typeof input.CANDIDATE_SHA === "string" ? input.CANDIDATE_SHA.trim() : "";
  if (!candidateSha) {
    errors.push("CANDIDATE_SHA is required.");
  } else if (!FULL_SHA_RE.test(candidateSha)) {
    errors.push(
      `CANDIDATE_SHA must be a full 40-character lowercase hex commit SHA, got "${candidateSha}".`,
    );
  }

  for (const key of REQUIRED_ORIGIN_ENV_KEYS) {
    const raw = input[key];
    if (typeof raw !== "string" || !raw.trim()) {
      errors.push(`${key} is required.`);
      continue;
    }
    try {
      assertLoopbackOrigin(raw, key);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  for (const key of REQUIRED_PATH_OR_VALUE_ENV_KEYS) {
    const raw = input[key];
    if (typeof raw !== "string" || !raw.trim()) {
      errors.push(`${key} is required.`);
    }
  }

  for (const key of REQUIRED_SESSION_COOKIE_ENV_KEYS) {
    const raw = input[key];
    if (typeof raw !== "string" || !raw.trim()) {
      errors.push(`${key} is required.`);
    } else if (!raw.includes(".")) {
      errors.push(`${key} must be a signed/JWT session cookie containing "."`);
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Invalid local acceptance inputs:\n- ${errors.join("\n- ")}`,
    );
  }

  return { valid: true, candidateSha };
}

export function parseSetCookieValue(setCookieHeaders, cookieName) {
  if (!cookieName) {
    return null;
  }
  const rawList = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : typeof setCookieHeaders === "string" && setCookieHeaders.trim()
      ? setCookieHeaders.split(/,(?=\s*[^;=,\s]+=)/)
      : [];

  const prefix = `${cookieName}=`;
  for (const entry of rawList) {
    if (typeof entry !== "string") {
      continue;
    }
    const firstPair = entry.split(";")[0]?.trim() ?? "";
    if (firstPair.startsWith(prefix)) {
      const value = firstPair.slice(prefix.length).trim();
      if (value) {
        return value;
      }
    }
  }
  return null;
}

export function redactLocalAcceptanceText(text, secrets = []) {
  if (typeof text !== "string" || !text) {
    return "";
  }
  let sanitized = text;

  const normalizedSecrets = Array.from(
    new Set(
      Array.from(secrets ?? [])
        .filter((s) => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim()),
    ),
  ).sort((a, b) => b.length - a.length);

  for (const secret of normalizedSecrets) {
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }

  sanitized = sanitized.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  sanitized = sanitized.replace(
    /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    "[REDACTED_JWT]",
  );
  sanitized = sanitized.replace(
    /(Bearer\s+)(?!\[REDACTED)[A-Za-z0-9._~+/=-]+/gi,
    "$1[REDACTED]",
  );
  sanitized = sanitized.replace(
    /((?:set-)?cookie\s*:\s*)([^\r\n]+)/gi,
    (_m, prefix, rest) =>
      `${prefix}${rest.replace(/([^=;\s]+=)[^;\r\n]+/g, "$1[REDACTED]")}`,
  );
  sanitized = sanitized.replace(
    /((?:drts_bank_console_session|drts_bank_console_role|drts_tenant_session|drts_tenant_csrf)=)[^;&\s"']+/gi,
    "$1[REDACTED]",
  );
  sanitized = sanitized.replace(/\bti_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]");
  sanitized = sanitized.replace(
    /("(?:password|invitationToken|invitation_token|signingSecret|signing_secret|privateKey|private_key|sessionCookie|session_cookie|accessToken|access_token|idToken|id_token|cookie|authorization|secret)"\s*:\s*)"[^"]*"/gi,
    '$1"[REDACTED]"',
  );
  sanitized = sanitized.replace(
    /((?:password|invitation_?token|signing_?secret|session_?cookie)\s*=\s*)([^\s,&"']+)/gi,
    "$1[REDACTED]",
  );

  return sanitized;
}

export function redactLocalAcceptanceEvidence(value, secrets = []) {
  if (typeof value === "string") {
    return redactLocalAcceptanceText(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactLocalAcceptanceEvidence(item, secrets));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactLocalAcceptanceEvidence(entry, secrets);
      }
    }
    return out;
  }
  return value;
}

export function extractLiveCaseResults(vitestJsonReport, secrets = []) {
  const allCases = [];
  for (const suite of vitestJsonReport?.testResults ?? []) {
    for (const assertion of suite?.assertionResults ?? []) {
      allCases.push({
        file: suite?.name ?? "",
        title: assertion?.title ?? "",
        fullName: assertion?.fullName ?? "",
        status: assertion?.status ?? "unknown",
        durationMs:
          typeof assertion?.duration === "number" ? assertion.duration : null,
        failureMessages: Array.isArray(assertion?.failureMessages)
          ? assertion.failureMessages.map((msg) =>
              redactLocalAcceptanceText(String(msg), secrets),
            )
          : [],
      });
    }
  }

  const matched = EXPECTED_LIVE_CASE_TITLES.map((title) => {
    const hits = allCases.filter((c) => c.title === title);
    if (hits.length === 0) {
      return {
        title,
        fullName: null,
        status: "missing",
        occurrences: 0,
        durationMs: null,
        failureMessages: [
          `Expected live case did not appear in Vitest report: ${title}`,
        ],
      };
    }
    const first = hits[0];
    return {
      title,
      fullName: first.fullName,
      status: hits.length === 1 ? first.status : "duplicate",
      occurrences: hits.length,
      durationMs: first.durationMs,
      failureMessages: hits.flatMap((h) => h.failureMessages),
    };
  });

  const allFivePassed = matched.every(
    (entry) => entry.occurrences === 1 && entry.status === "passed",
  );

  return {
    cases: matched,
    allFivePassed,
    passedCount: matched.filter(
      (entry) => entry.occurrences === 1 && entry.status === "passed",
    ).length,
    failedCount: matched.filter((entry) => entry.status === "failed").length,
    skippedCount: matched.filter(
      (entry) => entry.status === "skipped" || entry.status === "pending",
    ).length,
    missingCount: matched.filter((entry) => entry.status === "missing").length,
    totalCount: EXPECTED_LIVE_CASE_TITLES.length,
  };
}

export function buildLocalAcceptanceEvidence({
  candidateSha,
  workflowSha,
  runLabel = "local-run",
  services = {},
  syntheticData = {},
  vitestReport = null,
  exitCode = 1,
  secrets = [],
  notes = [],
  gitState = { tracked_dirty: false, tracked_dirty_files: [] },
  interruptedBySignal = null,
}) {
  if (!FULL_SHA_RE.test(candidateSha ?? "")) {
    throw new Error(
      `buildLocalAcceptanceEvidence requires a 40-char lowercase hex candidateSha, got "${candidateSha}".`,
    );
  }
  const liveCases = extractLiveCaseResults(vitestReport, secrets);
  const evidence = {
    schema_version: 1,
    task_id: "SR-LIVE-DOC-001-DEV-3",
    parent_task_id: "SR-LIVE-DOC-001",
    handoff_consumer: "DOC-LIVE-RUNNER-UPGRADE-20261005",
    environment: "local_dev_vm",
    official_acceptance_satisfied: false,
    run_label: runLabel,
    recorded_at: new Date().toISOString(),
    candidate_sha: candidateSha,
    workflow_sha: workflowSha || candidateSha,
    git_tracked_dirty: Boolean(gitState?.tracked_dirty),
    git_tracked_dirty_files: Array.isArray(gitState?.tracked_dirty_files)
      ? [...gitState.tracked_dirty_files]
      : [],
    interrupted_by_signal: interruptedBySignal,
    vitest_exit_code: exitCode,
    overall_passed:
      !interruptedBySignal && exitCode === 0 && liveCases.allFivePassed,
    services,
    synthetic_data: syntheticData,
    live_cases: liveCases,
    notes,
  };

  const redacted = redactLocalAcceptanceEvidence(evidence, secrets);
  for (const forbiddenKey of FORBIDDEN_FORMAL_ACCEPTANCE_KEYS) {
    if (Object.hasOwn(redacted, forbiddenKey)) {
      throw new Error(
        `Refusing to emit formal acceptance key "${forbiddenKey}" in local evidence.`,
      );
    }
  }
  return redacted;
}

function stableSerialize(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function createSignedControlledDownloadPath({
  host,
  kind,
  subjectId,
  manifestHash,
  signedAt,
  ttlMinutes = 15,
  keyId = "phase1-controlled-download-key-v1",
  signingSecret,
  signatureVersion = 1,
}) {
  const expiresAt = new Date(
    new Date(signedAt).getTime() + ttlMinutes * 60 * 1000,
  ).toISOString();
  const canonicalPayload = stableSerialize({
    kind,
    subjectId,
    manifestHash,
    signedAt,
    expiresAt,
    keyId,
    signatureVersion,
  });
  const signature = createHmac("sha256", signingSecret)
    .update(canonicalPayload)
    .digest("hex");
  const searchParams = new URLSearchParams({
    signed_at: signedAt,
    expires_at: expiresAt,
    key_id: keyId,
    manifest_hash: manifestHash,
    sig: signature,
    sig_v: String(signatureVersion),
  });
  return `${host}/${encodeURIComponent(kind)}/${encodeURIComponent(subjectId)}?${searchParams.toString()}`;
}

export function parseCliArgs(argv) {
  const opts = {
    evidenceOut:
      process.env.SR_LIVE_DOC_LOCAL_EVIDENCE_PATH || DEFAULT_EVIDENCE_PATH,
    logOut: process.env.SR_LIVE_DOC_LOCAL_LOG_PATH || DEFAULT_LOG_PATH,
    runLabel: process.env.SR_LIVE_DOC_LOCAL_RUN_LABEL || "local-run",
    noManageDb: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--evidence-out" && argv[i + 1]) {
      opts.evidenceOut = resolve(argv[++i]);
    } else if (arg === "--log-out" && argv[i + 1]) {
      opts.logOut = resolve(argv[++i]);
    } else if (arg === "--run-label" && argv[i + 1]) {
      opts.runLabel = argv[++i];
    } else if (arg === "--no-manage-db") {
      opts.noManageDb = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate free port")));
        return;
      }
      const { port } = address;
      server.close(() => resolvePort(port));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function runCommandOrThrow(
  cmd,
  args,
  { env, cwd = REPO_ROOT, timeout = 120000 } = {},
) {
  const result = spawnSync(cmd, args, {
    cwd,
    env: env ?? process.env,
    encoding: "utf8",
    timeout,
  });
  if (result.error) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed to start: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} exited ${result.status}:\n${(result.stdout || "").slice(-800)}\n${(result.stderr || "").slice(-800)}`,
    );
  }
  return result;
}

function getHeadSha() {
  const res = runCommandOrThrow("git", ["rev-parse", "HEAD"], {
    timeout: 10000,
  });
  const sha = res.stdout.trim();
  if (!FULL_SHA_RE.test(sha)) {
    throw new Error(`Invalid HEAD SHA: "${sha}"`);
  }
  return sha;
}

function isPostgresContainerRunning(containerName) {
  const res = spawnSync("docker", ["ps", "--format", "{{.Names}}"], {
    encoding: "utf8",
    timeout: 10000,
  });
  if (res.status !== 0) {
    return false;
  }
  return (res.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .includes(containerName);
}

async function waitForPostgresReady(containerName, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = spawnSync(
      "docker",
      ["exec", containerName, "pg_isready", "-U", "postgres"],
      { encoding: "utf8", timeout: 5000 },
    );
    if (res.status === 0) {
      return;
    }
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${containerName} pg_isready.`);
}

function sqlLiteral(value) {
  return String(value).replace(/'/g, "''");
}

function applyCanonicalMigrationsAndSeed({ containerName, databaseName }) {
  const migrationsDir = join(REPO_ROOT, "infra/migrations");
  const migrationFiles = readdirSync(migrationsDir)
    .filter((name) => /^V.*\.sql$/.test(name))
    .sort();

  const chunks = [];
  for (const filename of migrationFiles) {
    const version = filename.split("__")[0];
    const content = readFileSync(join(migrationsDir, filename), "utf8");
    const checksum = sha256Hex(content);
    chunks.push(`-- MIGRATION: ${filename}\n${content}\n;\n`);
    chunks.push(
      `DO $$ BEGIN IF to_regclass('admin.schema_migrations') IS NOT NULL THEN ` +
        `INSERT INTO admin.schema_migrations(version, file_name, checksum) ` +
        `VALUES ('${sqlLiteral(version)}', '${sqlLiteral(filename)}', '${sqlLiteral(checksum)}') ` +
        `ON CONFLICT (version) DO UPDATE SET file_name = EXCLUDED.file_name, checksum = EXCLUDED.checksum, applied_at = now(); ` +
        `END IF; END $$;\n`,
    );
  }

  const refSeedFile = "S0001__reference_seed.sql";
  const refSeedContent = readFileSync(
    join(REPO_ROOT, "infra/seeds", refSeedFile),
    "utf8",
  );
  const refSeedName = refSeedFile.replace(/\.sql$/, "");
  const refSeedChecksum = sha256Hex(refSeedContent);
  chunks.push(`-- SEED: ${refSeedFile}\n${refSeedContent}\n;\n`);
  chunks.push(
    `INSERT INTO admin.seed_runs(seed_name, file_name, checksum) ` +
      `VALUES ('${sqlLiteral(refSeedName)}', '${sqlLiteral(refSeedFile)}', '${sqlLiteral(refSeedChecksum)}') ` +
      `ON CONFLICT (seed_name) DO NOTHING;\n`,
  );

  // Synthetic ephemeral platform_admin principal/membership/role binding so
  // POST /api/auth/token can issue a genuine local session for provisioning
  // synthetic tenants/users without forging tokens.
  const nowIso = new Date().toISOString();
  const principalRecord = {
    principalId: "pa-admin-001",
    sourceRef: "jwt_principal:platform:pa-admin-001",
    issuer: "https://auth.local.drts.internal",
    subject: "pa-admin-001",
    principalType: "human",
    email: "admin@platform.drts",
    emailVerified: true,
    displayName: "Local Acceptance Platform Admin",
    status: "active",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const membershipRecord = {
    membershipId: "membership_local_pa_admin_001",
    sourceRef: "local_acceptance:membership:pa-admin-001",
    principalId: "pa-admin-001",
    realm: "platform",
    scopeRef: "platform:global",
    tenantId: null,
    partnerId: null,
    status: "active",
    invitedByPrincipalId: null,
    invitationId: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const roleBindingRecord = {
    roleBindingId: "rb_local_pa_admin_001_platform_admin",
    sourceRef: "local_acceptance:rb:pa-admin-001:platform_admin",
    membershipId: "membership_local_pa_admin_001",
    roleCode: "platform_admin",
    grantedByPrincipalId: "pa-admin-001",
    approvalId: null,
    validFrom: "2026-01-01T00:00:00.000Z",
    validTo: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  chunks.push(
    `INSERT INTO iam.identity_principals(principal_id, source_ref, issuer, subject, principal_type, email_normalized, email_verified, display_name, account_status, created_at, updated_at, record) ` +
      `VALUES ('pa-admin-001', 'jwt_principal:platform:pa-admin-001', 'https://auth.local.drts.internal', 'pa-admin-001', 'human', 'admin@platform.drts', true, 'Local Acceptance Platform Admin', 'active', '${nowIso}', '${nowIso}', '${sqlLiteral(JSON.stringify(principalRecord))}'::jsonb) ` +
      `ON CONFLICT (principal_id) DO NOTHING;\n`,
    `INSERT INTO iam.identity_memberships(membership_id, source_ref, principal_id, realm, scope_ref, tenant_id, partner_id, membership_status, invited_by_principal_id, invitation_id, created_at, updated_at, record) ` +
      `VALUES ('membership_local_pa_admin_001', 'local_acceptance:membership:pa-admin-001', 'pa-admin-001', 'platform', 'platform:global', NULL, NULL, 'active', NULL, NULL, '${nowIso}', '${nowIso}', '${sqlLiteral(JSON.stringify(membershipRecord))}'::jsonb) ` +
      `ON CONFLICT (membership_id) DO NOTHING;\n`,
    `INSERT INTO iam.identity_role_bindings(role_binding_id, source_ref, membership_id, role_code, granted_by_principal_id, approval_id, valid_from, valid_to, created_at, updated_at, record) ` +
      `VALUES ('rb_local_pa_admin_001_platform_admin', 'local_acceptance:rb:pa-admin-001:platform_admin', 'membership_local_pa_admin_001', 'platform_admin', 'pa-admin-001', NULL, '2026-01-01T00:00:00.000Z', NULL, '${nowIso}', '${nowIso}', '${sqlLiteral(JSON.stringify(roleBindingRecord))}'::jsonb) ` +
      `ON CONFLICT (role_binding_id) DO NOTHING;\n`,
  );

  // Synthetic ephemeral ops_admin principal so POST /api/auth/token can issue a
  // real local ops session for seeding underscore-category complaints.
  const opsPrincipalRecord = {
    principalId: "ops-local-001",
    sourceRef: "jwt_principal:ops:ops-local-001",
    issuer: "https://auth.local.drts.internal",
    subject: "ops-local-001",
    principalType: "human",
    email: "ops@platform.drts",
    emailVerified: true,
    displayName: "Local Acceptance Ops Admin",
    status: "active",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const opsMembershipRecord = {
    membershipId: "membership_local_ops_001",
    sourceRef: "local_acceptance:membership:ops-local-001",
    principalId: "ops-local-001",
    realm: "ops",
    scopeRef: "ops:global",
    tenantId: null,
    partnerId: null,
    status: "active",
    invitedByPrincipalId: null,
    invitationId: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const opsRoleBindingRecord = {
    roleBindingId: "rb_local_ops_001_ops_user",
    sourceRef: "local_acceptance:rb:ops-local-001:ops_user",
    membershipId: "membership_local_ops_001",
    roleCode: "ops_user",
    grantedByPrincipalId: "ops-local-001",
    approvalId: null,
    validFrom: "2026-01-01T00:00:00.000Z",
    validTo: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  chunks.push(
    `INSERT INTO iam.identity_principals(principal_id, source_ref, issuer, subject, principal_type, email_normalized, email_verified, display_name, account_status, created_at, updated_at, record) ` +
      `VALUES ('ops-local-001', 'jwt_principal:ops:ops-local-001', 'https://auth.local.drts.internal', 'ops-local-001', 'human', 'ops@platform.drts', true, 'Local Acceptance Ops Admin', 'active', '${nowIso}', '${nowIso}', '${sqlLiteral(JSON.stringify(opsPrincipalRecord))}'::jsonb) ` +
      `ON CONFLICT (principal_id) DO NOTHING;\n`,
    `INSERT INTO iam.identity_memberships(membership_id, source_ref, principal_id, realm, scope_ref, tenant_id, partner_id, membership_status, invited_by_principal_id, invitation_id, created_at, updated_at, record) ` +
      `VALUES ('membership_local_ops_001', 'local_acceptance:membership:ops-local-001', 'ops-local-001', 'ops', 'ops:global', NULL, NULL, 'active', NULL, NULL, '${nowIso}', '${nowIso}', '${sqlLiteral(JSON.stringify(opsMembershipRecord))}'::jsonb) ` +
      `ON CONFLICT (membership_id) DO NOTHING;\n`,
    `INSERT INTO iam.identity_role_bindings(role_binding_id, source_ref, membership_id, role_code, granted_by_principal_id, approval_id, valid_from, valid_to, created_at, updated_at, record) ` +
      `VALUES ('rb_local_ops_001_ops_user', 'local_acceptance:rb:ops-local-001:ops_user', 'membership_local_ops_001', 'ops_user', 'ops-local-001', NULL, '2026-01-01T00:00:00.000Z', NULL, '${nowIso}', '${nowIso}', '${sqlLiteral(JSON.stringify(opsRoleBindingRecord))}'::jsonb) ` +
      `ON CONFLICT (role_binding_id) DO NOTHING;\n`,
  );

  // Synthetic completed zero-amount business_dispatch trip in 2026-02 so the
  // invoice case exercises TWD 0.00 amount/tenant PDF verification without
  // touching the 2026-03 bank statement period.
  const zeroOrderRecord = {
    orderId: "order-local-zero-202602-001",
    orderNo: "ORD-LOCAL-ZERO-202602-001",
    status: "completed",
    orderSource: "portal",
    serviceBucket: "business_dispatch",
    businessDispatchSubtype: "enterprise_dispatch",
    dispatchSemantics: "direct_dispatch",
    tenantId: "tenant-demo-001",
    costCenter: "CC-ZERO-LOCAL",
    reservationWindowStart: null,
    pickup: {
      address: "Taipei Main Station",
      latitude: 25.0478,
      longitude: 121.517,
    },
    dropoff: {
      address: "Taoyuan Airport T1",
      latitude: 25.0777,
      longitude: 121.2328,
    },
    cancelReason: null,
    quotedFare: { currency: "TWD", amountMinor: 0 },
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    benefitReference: null,
    passenger: { passengerId: "rider-local-zero-001" },
    createdAt: "2026-02-15T09:30:00.000Z",
    updatedAt: "2026-02-15T10:00:00.000Z",
  };
  const zeroTaskRecord = {
    taskId: "task-local-zero-202602-001",
    orderId: "order-local-zero-202602-001",
    dispatchJobId: "job-local-zero-202602-001",
    assignmentId: "asgn-local-zero-202602-001",
    driverId: "drv-demo-001",
    status: "completed",
    acceptedAt: "2026-02-15T09:32:00.000Z",
    arrivedPickupAt: "2026-02-15T09:38:00.000Z",
    startedAt: "2026-02-15T09:40:00.000Z",
    completedAt: "2026-02-15T10:00:00.000Z",
    fare: { currency: "TWD", amountMinor: 0 },
    createdAt: "2026-02-15T09:30:00.000Z",
    updatedAt: "2026-02-15T10:00:00.000Z",
  };
  chunks.push(
    `INSERT INTO ops.phase1_owned_orders(order_id, order_no, status, order_source, service_bucket, dispatch_semantics, created_at, updated_at, record) ` +
      `VALUES ('order-local-zero-202602-001', 'ORD-LOCAL-ZERO-202602-001', 'completed', 'portal', 'business_dispatch', 'direct_dispatch', '2026-02-15T09:30:00.000Z', '2026-02-15T10:00:00.000Z', '${sqlLiteral(JSON.stringify(zeroOrderRecord))}'::jsonb) ` +
      `ON CONFLICT (order_id) DO NOTHING;\n`,
    `INSERT INTO ops.phase1_driver_tasks(task_id, order_id, dispatch_job_id, assignment_id, status, created_at, updated_at, record) ` +
      `VALUES ('task-local-zero-202602-001', 'order-local-zero-202602-001', 'job-local-zero-202602-001', 'asgn-local-zero-202602-001', 'completed', '2026-02-15T09:30:00.000Z', '2026-02-15T10:00:00.000Z', '${sqlLiteral(JSON.stringify(zeroTaskRecord))}'::jsonb) ` +
      `ON CONFLICT (task_id) DO NOTHING;\n`,
  );

  const combinedSql = chunks.join("\n");
  const res = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      containerName,
      "psql",
      "-U",
      "postgres",
      "-d",
      databaseName,
      "-v",
      "ON_ERROR_STOP=1",
    ],
    {
      input: combinedSql,
      encoding: "utf8",
      timeout: 120000,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (res.error) {
    throw new Error(
      `Applying canonical migrations/seed failed to start: ${res.error.message}`,
    );
  }
  if (res.status !== 0) {
    throw new Error(
      `Applying canonical migrations/seed exited ${res.status}:\n${(res.stdout || "").slice(-800)}\n${(res.stderr || "").slice(-1200)}`,
    );
  }
  return { migrationCount: migrationFiles.length, seed: refSeedFile };
}

async function waitForServiceHealth({
  name,
  url,
  expectedSha,
  timeoutMs = 120000,
  logBuffer,
}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response yet";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(5000),
      });
      const observedSha = res.headers.get("x-drts-candidate-sha");
      if (res.status === 200) {
        if (observedSha !== expectedSha) {
          lastError = `status 200 but x-drts-candidate-sha="${observedSha}" (expected "${expectedSha}")`;
        } else {
          return {
            name,
            url,
            status: res.status,
            candidate_sha: observedSha,
            healthy: true,
          };
        }
      } else {
        lastError = `status ${res.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(1000);
  }
  const tail = logBuffer.slice(-20).join("");
  throw new Error(
    `Service "${name}" failed readiness at ${url} (${lastError}). Recent log:\n${tail}`,
  );
}

function killProcessGroup(child, signal) {
  if (!child || child.exitCode !== null || !child.pid) {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already exited
    }
  }
}

async function stopChildren(children) {
  for (const entry of children) {
    killProcessGroup(entry.proc, "SIGTERM");
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const alive = children.some((entry) => entry.proc.exitCode === null);
    if (!alive) {
      return;
    }
    await sleep(250);
  }
  for (const entry of children) {
    killProcessGroup(entry.proc, "SIGKILL");
  }
}

function extractOutboxInvitationToken(outboxDir, recipientEmail) {
  const outboxPath = join(outboxDir, "outbox.json");
  if (!existsSync(outboxPath)) {
    throw new Error(`Notification outbox file not found at ${outboxPath}`);
  }
  const outbox = JSON.parse(readFileSync(outboxPath, "utf8"));
  const deliveries = Object.values(outbox?.deliveries ?? {});
  const normalized = recipientEmail.trim().toLowerCase();
  const match = deliveries
    .map((d) => ({
      message: d?.message ?? d,
      queuedAt: d?.receipt?.queuedAt ?? d?.createdAt ?? "",
    }))
    .filter(
      ({ message }) =>
        typeof message?.recipientEmail === "string" &&
        message.recipientEmail.trim().toLowerCase() === normalized,
    )
    .sort((a, b) => String(b.queuedAt).localeCompare(String(a.queuedAt)))[0];

  if (!match || typeof match.message?.body !== "string") {
    throw new Error(
      `No queued invitation email found in outbox for ${recipientEmail}`,
    );
  }
  const tokenMatch = match.message.body.match(/\b(ti_[A-Za-z0-9_-]+)\b/);
  if (!tokenMatch) {
    throw new Error(
      `Queued invitation email for ${recipientEmail} did not contain an invitation token`,
    );
  }
  return tokenMatch[1];
}

async function fetchJsonOrThrow(url, init = {}, label = url) {
  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    throw new Error(
      `${label} failed with HTTP ${res.status}: ${text.slice(0, 600)}`,
    );
  }
  return { res, json, text };
}

function getSetCookies(headers) {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function unwrapData(envelope) {
  return envelope && typeof envelope === "object" && "data" in envelope
    ? envelope.data
    : envelope;
}

async function runLocalStackAcceptance() {
  const opts = parseCliArgs(process.argv.slice(2));
  const headSha = getHeadSha();
  const candidateSha = resolveCandidateShaBinding({
    envCandidateSha: process.env.CANDIDATE_SHA,
    headSha,
  });
  const workflowSha = process.env.WORKFLOW_SHA?.trim() || candidateSha;
  if (!FULL_SHA_RE.test(workflowSha)) {
    throw new Error(`Invalid WORKFLOW_SHA: "${workflowSha}"`);
  }

  const dbConfig = resolveDatabaseConfig({
    databaseUrl: process.env.DATABASE_URL,
    noManageDb: opts.noManageDb,
  });
  const gitState = getTrackedDirtyState(REPO_ROOT);
  checkWorkspacePrerequisites(REPO_ROOT);
  const trackedSnapshot = snapshotTrackedFiles(
    REPO_ROOT,
    TRACKED_NEXT_ENV_FILES,
  );

  const apiEntry = join(REPO_ROOT, "apps/api/dist/main.js");

  const logs = [];
  const secrets = [];
  const log = (line) => {
    const safe = redactLocalAcceptanceText(line, secrets);
    logs.push(safe.endsWith("\n") ? safe : `${safe}\n`);
    process.stdout.write(safe.endsWith("\n") ? safe : `${safe}\n`);
  };

  const runId = randomUUID().slice(0, 8);
  const pgContainerName =
    process.env.POSTGRES_CONTAINER_NAME || "drts-postgres";
  const pgPort = Number(process.env.POSTGRES_PORT || 5432);
  const ephemeralDbName = `sr_live_doc_001_local_${runId}`;
  const { manageDb, externalDbUrl } = dbConfig;

  let startedPostgres = false;
  let createdEphemeralDb = false;
  let activeDatabaseUrl = externalDbUrl;
  const children = [];
  const tmpDir = mkdtempSync(join(tmpdir(), `sr-live-doc-001-${runId}-`));
  const outboxDir = join(tmpDir, "outbox");
  mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
  const publicKeyPath = join(tmpDir, "local-bank-public-key.pem");
  const vitestReportPath = join(tmpDir, "vitest-live-report.json");

  const serviceStatus = {};
  const syntheticData = {};
  const notes = [
    "Environment is local_dev_vm (not shared dev or production).",
    "Local pass does NOT satisfy SR-LIVE-DOC-001 formal acceptance keys.",
    "Local platform-admin-web runs with CONTROL_PLANE_IAP_ENABLED=false (proxy injects default platform_admin identity); local pass cannot prove production IAP login.",
  ];
  if (gitState.tracked_dirty) {
    notes.push(
      `Warning: tracked files modified before run: ${gitState.tracked_dirty_files.join(", ")}`,
    );
  }
  let vitestReport = null;
  let vitestExitCode = 1;
  let interruptedBySignal = null;
  let outputsWritten = false;

  const writeOutputsOnce = () => {
    if (outputsWritten) return null;
    outputsWritten = true;
    const evidence = buildLocalAcceptanceEvidence({
      candidateSha,
      workflowSha,
      runLabel: opts.runLabel,
      services: serviceStatus,
      syntheticData,
      vitestReport,
      exitCode: vitestExitCode,
      secrets,
      notes,
      gitState,
      interruptedBySignal,
    });

    mkdirSync(dirname(opts.evidenceOut), { recursive: true });
    mkdirSync(dirname(opts.logOut), { recursive: true });
    const evidenceText = JSON.stringify(evidence, null, 2) + "\n";
    const logText = redactLocalAcceptanceText(logs.join(""), secrets);
    writeFileSync(opts.evidenceOut, evidenceText, "utf8");
    writeFileSync(opts.logOut, logText, "utf8");

    const evidenceSha256 = sha256Hex(evidenceText);
    const logSha256 = sha256Hex(logText);

    process.stdout.write(
      `\n=== SR-LIVE-DOC-001-DEV-3 Local Acceptance Summary (${opts.runLabel}) ===\n`,
    );
    process.stdout.write(`environment: ${evidence.environment}\n`);
    process.stdout.write(`candidate_sha: ${evidence.candidate_sha}\n`);
    process.stdout.write(`git_tracked_dirty: ${evidence.git_tracked_dirty}\n`);
    if (evidence.interrupted_by_signal) {
      process.stdout.write(
        `interrupted_by_signal: ${evidence.interrupted_by_signal}\n`,
      );
    }
    process.stdout.write(
      `official_acceptance_satisfied: ${evidence.official_acceptance_satisfied}\n`,
    );
    process.stdout.write(
      `live_cases: ${evidence.live_cases.passedCount}/${evidence.live_cases.totalCount} passed (failed=${evidence.live_cases.failedCount}, skipped=${evidence.live_cases.skippedCount}, missing=${evidence.live_cases.missingCount})\n`,
    );
    for (const c of evidence.live_cases.cases) {
      process.stdout.write(`  - [${c.status}] ${c.title}\n`);
    }
    process.stdout.write(
      `evidence: ${opts.evidenceOut} (sha256=${evidenceSha256})\n`,
    );
    process.stdout.write(`log:      ${opts.logOut} (sha256=${logSha256})\n`);
    return evidence;
  };

  let cleaningUp = false;
  let cleanupPromise = null;
  const cleanup = () => {
    if (cleaningUp) return cleanupPromise;
    cleaningUp = true;
    cleanupPromise = (async () => {
      log(`[cleanup] Stopping ${children.length} local child process(es)...`);
      await stopChildren(children);

      const restoredFiles = restoreTrackedFiles(trackedSnapshot);
      if (restoredFiles.length > 0) {
        log(
          `[cleanup] Restored tracked next-env files: ${restoredFiles.join(", ")}`,
        );
      }

      if (manageDb && createdEphemeralDb) {
        log(
          `[cleanup] Dropping ephemeral DB ${ephemeralDbName} (preserving existing volumes)...`,
        );
        spawnSync(
          "docker",
          [
            "exec",
            pgContainerName,
            "psql",
            "-U",
            "postgres",
            "-d",
            "postgres",
            "-c",
            `DROP DATABASE IF EXISTS "${ephemeralDbName}" WITH (FORCE);`,
          ],
          { encoding: "utf8", timeout: 15000 },
        );
      }

      if (manageDb && startedPostgres) {
        log(
          "[cleanup] Stopping postgres container started by this run (volumes untouched)...",
        );
        spawnSync(
          "docker",
          ["compose", "-f", "docker-compose.dev.yml", "stop", "postgres"],
          { cwd: REPO_ROOT, encoding: "utf8", timeout: 30000 },
        );
      }

      rmSync(tmpDir, { recursive: true, force: true });
      log("[cleanup] Removed temp directory and ephemeral key material.");
    })();
    return cleanupPromise;
  };

  const onSignal = (signal) => {
    if (interruptedBySignal) {
      return;
    }
    interruptedBySignal = signal;
    vitestExitCode = signal === "SIGTERM" ? 143 : 130;
    notes.push(`Interrupted by signal ${signal}.`);
    log(`[signal] Received ${signal}; cleaning up and writing evidence...`);
    cleanup()
      .catch((err) => {
        log(
          `[cleanup:error] ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        writeOutputsOnce();
        process.exit(vitestExitCode);
      });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    log(
      `[init] task=SR-LIVE-DOC-001-DEV-3 run_label=${opts.runLabel} candidate_sha=${candidateSha}`,
    );

    // 1. Database setup
    if (manageDb) {
      if (!isPostgresContainerRunning(pgContainerName)) {
        log(
          `[db] Starting postgres via docker-compose.dev.yml (image postgis/postgis:16-3.4, 127.0.0.1:${pgPort})...`,
        );
        runCommandOrThrow(
          "docker",
          ["compose", "-f", "docker-compose.dev.yml", "up", "-d", "postgres"],
          {
            env: { ...process.env, DEV_INFRA_BIND_ADDRESS: "127.0.0.1" },
            timeout: 60000,
          },
        );
        startedPostgres = true;
      } else {
        log(
          `[db] Reusing already-running ${pgContainerName} (will not stop it on exit).`,
        );
      }

      await waitForPostgresReady(pgContainerName);
      log(`[db] Creating ephemeral DB ${ephemeralDbName}...`);
      runCommandOrThrow(
        "docker",
        [
          "exec",
          pgContainerName,
          "psql",
          "-U",
          "postgres",
          "-d",
          "postgres",
          "-c",
          `CREATE DATABASE "${ephemeralDbName}";`,
        ],
        { timeout: 15000 },
      );
      createdEphemeralDb = true;
      activeDatabaseUrl = `postgresql://postgres:postgres@127.0.0.1:${pgPort}/${ephemeralDbName}`;
      secrets.push(activeDatabaseUrl);

      log(
        `[db] Applying canonical migrations (infra/migrations) and reference seed to ${ephemeralDbName}...`,
      );
      const dbInit = applyCanonicalMigrationsAndSeed({
        containerName: pgContainerName,
        databaseName: ephemeralDbName,
      });
      log(
        `[db] Applied ${dbInit.migrationCount} migrations and ${dbInit.seed} to ${ephemeralDbName}.`,
      );
    } else {
      log(
        "[db] Using caller-supplied DATABASE_URL (skipping Docker management).",
      );
      secrets.push(activeDatabaseUrl);
    }

    // 2. Allocate 4 loopback ports
    const [apiPort, bankPort, tenantPort, platformPort] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
    ]);
    const apiOrigin = `http://127.0.0.1:${apiPort}`;
    const bankOrigin = `http://127.0.0.1:${bankPort}`;
    const tenantOrigin = `http://127.0.0.1:${tenantPort}`;
    const platformOrigin = `http://127.0.0.1:${platformPort}`;

    // 3. Ephemeral keys & secrets (never committed)
    const rsaKeyPair = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const bankKeyId = `local-acceptance-rsa-2048-${runId}`;
    writeFileSync(publicKeyPath, rsaKeyPair.publicKey, { mode: 0o600 });
    const publicKeySha256 = sha256Hex(rsaKeyPair.publicKey);

    const jwtSecret = randomBytes(32).toString("hex");
    const controlledDownloadSecret = randomBytes(32).toString("hex");
    const bankSessionSecret = randomBytes(32).toString("hex");
    const bankTrustedProxySecret = randomBytes(32).toString("hex");
    const cookieSecret = randomBytes(32).toString("hex");
    const csrfSecret = randomBytes(32).toString("hex");
    const sessionSecret = randomBytes(32).toString("hex");
    const passwordPepper = randomBytes(32).toString("hex");
    const primaryPassword = `LocalAcc!${randomBytes(12).toString("hex")}`;
    const crossPassword = `LocalCross!${randomBytes(12).toString("hex")}`;

    secrets.push(
      rsaKeyPair.privateKey,
      jwtSecret,
      controlledDownloadSecret,
      bankSessionSecret,
      bankTrustedProxySecret,
      cookieSecret,
      csrfSecret,
      sessionSecret,
      passwordPepper,
      primaryPassword,
      crossPassword,
    );

    const startService = (name, cmd, args, env, cwd = REPO_ROOT) => {
      const logBuffer = [];
      const proc = spawn(cmd, args, {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const onData = (streamName) => (chunk) => {
        const text = chunk.toString("utf8");
        logBuffer.push(text);
        if (logBuffer.length > 200) logBuffer.shift();
        const safe = redactLocalAcceptanceText(text, secrets);
        logs.push(`[${name}:${streamName}] ${safe}`);
      };
      proc.stdout.on("data", onData("out"));
      proc.stderr.on("data", onData("err"));
      children.push({ name, proc, logBuffer });
      return { proc, logBuffer };
    };

    const baseEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: "C.UTF-8",
      DRTS_ENV: "development",
      NODE_ENV: "development",
      DRTS_CANDIDATE_SHA: candidateSha,
      CANDIDATE_SHA: candidateSha,
    };

    const apiResolveHookPath = join(tmpDir, "resolve-workspace.cjs");
    const workspacePackages = {
      "@drts/contracts": join(REPO_ROOT, "packages/contracts/dist/index.js"),
      "@drts/control-plane-auth": join(
        REPO_ROOT,
        "packages/control-plane-auth/dist/index.js",
      ),
    };
    writeFileSync(
      apiResolveHookPath,
      [
        'const Module = require("node:module");',
        `const overrides = ${JSON.stringify(workspacePackages)};`,
        "const origResolve = Module._resolveFilename;",
        "Module._resolveFilename = function (request, parent, isMain, options) {",
        "  if (Object.hasOwn(overrides, request)) return overrides[request];",
        "  return origResolve.call(this, request, parent, isMain, options);",
        "};",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    log(`[svc] Starting API on ${apiOrigin}...`);
    const apiSvc = startService(
      "api",
      "node",
      ["-r", apiResolveHookPath, apiEntry],
      {
        ...baseEnv,
        API_HOST: "127.0.0.1",
        API_PORT: String(apiPort),
        AUTH_MODE: "local",
        DATABASE_URL: activeDatabaseUrl,
        JWT_SECRET: jwtSecret,
        CONTROLLED_DOWNLOAD_SIGNING_SECRET: controlledDownloadSecret,
        COOKIE_SECRET: cookieSecret,
        CSRF_SECRET: csrfSecret,
        SESSION_SECRET: sessionSecret,
        PASSWORD_PEPPER_SECRETS_JSON: JSON.stringify({ v1: passwordPepper }),
        PASSWORD_PEPPER_CURRENT_VERSION: "v1",
        NOTIFICATION_OUTBOX_DIRECTORY: outboxDir,
        DOCUMENT_ARTIFACT_STORAGE_PROVIDER: "memory",
        DRTS_DEV_MFA_WAIVED: "true",
      },
    );

    log(`[svc] Starting bank-console-web on ${bankOrigin}...`);
    const bankSvc = startService(
      "bank-console-web",
      "pnpm",
      [
        "--filter",
        "@drts/bank-console-web",
        "exec",
        "next",
        "dev",
        "--webpack",
        "--hostname",
        "127.0.0.1",
        "--port",
        String(bankPort),
      ],
      {
        ...baseEnv,
        DRTS_API_URL: apiOrigin,
        BANK_SESSION_SECRET: bankSessionSecret,
        BANK_TRUSTED_PROXY_SECRET: bankTrustedProxySecret,
        BANK_ARTIFACT_SIGNING_PRIVATE_KEY: rsaKeyPair.privateKey,
        BANK_ARTIFACT_SIGNING_KEY_ID: bankKeyId,
      },
    );

    log(`[svc] Starting tenant-console-web on ${tenantOrigin}...`);
    const tenantSvc = startService(
      "tenant-console-web",
      "pnpm",
      [
        "--filter",
        "@drts/tenant-console-web",
        "exec",
        "next",
        "dev",
        "--webpack",
        "--hostname",
        "127.0.0.1",
        "--port",
        String(tenantPort),
      ],
      {
        ...baseEnv,
        DRTS_API_URL: apiOrigin,
        COOKIE_SECRET: cookieSecret,
        CSRF_SECRET: csrfSecret,
        SESSION_SECRET: sessionSecret,
      },
    );

    log(`[svc] Starting platform-admin-web on ${platformOrigin}...`);
    const platformSvc = startService(
      "platform-admin-web",
      "pnpm",
      [
        "--filter",
        "@drts/platform-admin-web",
        "exec",
        "next",
        "dev",
        "--webpack",
        "--hostname",
        "127.0.0.1",
        "--port",
        String(platformPort),
      ],
      {
        ...baseEnv,
        DRTS_API_URL: apiOrigin,
        JWT_SECRET: jwtSecret,
        CONTROL_PLANE_IAP_ENABLED: "false",
        STRICT_IAP_MODE: "false",
      },
    );

    // 4. Wait for health checks + verify x-drts-candidate-sha on all 4 services
    const healthChecks = await Promise.all([
      waitForServiceHealth({
        name: "api",
        url: `${apiOrigin}/api/health`,
        expectedSha: candidateSha,
        timeoutMs: 90000,
        logBuffer: apiSvc.logBuffer,
      }),
      waitForServiceHealth({
        name: "bank-console-web",
        url: `${bankOrigin}/healthz`,
        expectedSha: candidateSha,
        timeoutMs: 120000,
        logBuffer: bankSvc.logBuffer,
      }),
      waitForServiceHealth({
        name: "tenant-console-web",
        url: `${tenantOrigin}/healthz`,
        expectedSha: candidateSha,
        timeoutMs: 120000,
        logBuffer: tenantSvc.logBuffer,
      }),
      waitForServiceHealth({
        name: "platform-admin-web",
        url: `${platformOrigin}/control-plane-proxy/health`,
        expectedSha: candidateSha,
        timeoutMs: 120000,
        logBuffer: platformSvc.logBuffer,
      }),
    ]);
    for (const h of healthChecks) {
      serviceStatus[h.name] = h;
      log(
        `[svc] ${h.name} healthy (${h.status}) x-drts-candidate-sha=${h.candidate_sha}`,
      );
    }

    // 5. Authenticate bank console roles via real /api/auth/login endpoint
    const loginBankRole = async (role) => {
      const res = await fetch(`${bankOrigin}/api/auth/login`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "x-trusted-proxy-secret": bankTrustedProxySecret,
          "x-authenticated-tenant": "acme",
          "x-authenticated-role": role,
        },
        body: JSON.stringify({ bank: "acme", role }),
      });
      if (res.status !== 303) {
        const body = await res.text();
        throw new Error(
          `Bank login for ${role} failed (${res.status}): ${body.slice(0, 400)}`,
        );
      }
      const cookieVal = parseSetCookieValue(
        getSetCookies(res.headers),
        "drts_bank_console_session",
      );
      if (!cookieVal) {
        throw new Error(
          `Bank login for ${role} did not return drts_bank_console_session cookie`,
        );
      }
      secrets.push(cookieVal);
      return cookieVal;
    };

    log(
      "[auth] Logging in bank_finance and bank_ops_viewer via bank-console-web...",
    );
    const bankFinanceCookie = await loginBankRole("bank_finance");
    const bankOpsViewerCookie = await loginBankRole("bank_ops_viewer");

    // 6. Mint a genuine local platform_admin session + step-up proofs via API auth endpoints
    log(
      "[auth] Issuing local platform_admin session via POST /api/auth/token...",
    );
    const platformTokenRes = await fetchJsonOrThrow(
      `${apiOrigin}/api/auth/token`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-actor-type": "platform_admin",
          "x-actor-id": "pa-admin-001",
          "x-realm": "platform",
          "x-roles": "superadmin",
          "x-session-id": `local-platform-session-${runId}`,
          "x-scopes":
            "platform:read,platform:write,tenants:read,tenants:write,tenant:read,tenant:write,tenant:users:read,tenant:users:write,tenant:billing:read,tenant:billing:write,billing:read,billing:write,reports:read,reports:write",
        },
        body: JSON.stringify({}),
      },
      "issue platform_admin session token",
    );
    const platformTokenData = unwrapData(platformTokenRes.json);
    const platformBearer = platformTokenData?.token;
    if (!platformBearer) {
      throw new Error("POST /api/auth/token did not return token");
    }
    secrets.push(platformBearer);

    const createStepUpProof = async (actionId) => {
      const proofRes = await fetchJsonOrThrow(
        `${apiOrigin}/api/identity/step-up-proofs`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${platformBearer}`,
          },
          body: JSON.stringify({ actionId }),
        },
        `create step-up proof (${actionId})`,
      );
      const proofData = unwrapData(proofRes.json);
      const ref = proofData?.step_up_reference ?? proofData?.stepUpReference;
      if (!ref) {
        throw new Error(
          `Step-up proof for ${actionId} missing stepUpReference`,
        );
      }
      secrets.push(ref);
      return ref;
    };

    // 7. Create synthetic cross-tenant via platform-admin API with real step-up proof
    const crossTenantCode = `sr_live_cross_${runId}`;
    log(`[seed] Creating synthetic cross-tenant code=${crossTenantCode}...`);
    const createTenantStepUp = await createStepUpProof(
      "platform:tenants:create",
    );
    const crossTenantRes = await fetchJsonOrThrow(
      `${apiOrigin}/api/platform-admin/tenants`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${platformBearer}`,
          "x-drts-step-up-reference": createTenantStepUp,
        },
        body: JSON.stringify({
          name: `SR Live Doc Synthetic Cross ${runId}`,
          code: crossTenantCode,
          status: "active",
          bootstrapAdminEmail: `cross-admin-${runId}@local.invalid`,
        }),
      },
      "create cross tenant",
    );
    const crossTenantData = unwrapData(crossTenantRes.json);
    const crossTenantId =
      crossTenantData?.id || `tenant-${crossTenantCode.replace(/_/g, "-")}`;

    // 8. Invite, accept-with-password, and password-login 2 real tenant users
    const primaryTenantId = "tenant-demo-001";
    const onboardTenantFinanceUser = async (
      tenantId,
      email,
      displayName,
      password,
    ) => {
      log(`[auth] Inviting synthetic user in ${tenantId}...`);
      const inviteStepUp = await createStepUpProof("tenant:users:create");
      await fetchJsonOrThrow(
        `${apiOrigin}/api/tenant/users`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${platformBearer}`,
            "x-drts-step-up-reference": inviteStepUp,
            "x-tenant-id": tenantId,
          },
          body: JSON.stringify({
            email,
            displayName,
            roleCode: "tenant_finance_admin",
          }),
        },
        `invite tenant user (${tenantId})`,
      );

      const invitationToken = extractOutboxInvitationToken(outboxDir, email);
      secrets.push(invitationToken);

      await fetchJsonOrThrow(
        `${tenantOrigin}/api/auth/tenant/invitation/accept-with-password`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ invitationToken, password }),
        },
        `accept invitation (${tenantId})`,
      );

      const loginRes = await fetchJsonOrThrow(
        `${tenantOrigin}/api/auth/tenant/password-login`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password, tenantId }),
        },
        `tenant password-login (${tenantId})`,
      );
      const sessionCookie = parseSetCookieValue(
        getSetCookies(loginRes.res.headers),
        "drts_tenant_session",
      );
      if (!sessionCookie) {
        throw new Error(
          `Tenant password-login (${tenantId}) did not return drts_tenant_session cookie`,
        );
      }
      secrets.push(sessionCookie);
      return sessionCookie;
    };

    const primaryEmail = `sr-live-primary-${runId}@local.invalid`;
    const crossEmail = `sr-live-cross-${runId}@local.invalid`;
    const tenantCookie = await onboardTenantFinanceUser(
      primaryTenantId,
      primaryEmail,
      "Synthetic Primary Finance",
      primaryPassword,
    );
    const crossTenantCookie = await onboardTenantFinanceUser(
      crossTenantId,
      crossEmail,
      "Synthetic Cross Finance",
      crossPassword,
    );

    // 8. Seed synthetic zero-amount tenant invoice via API using authenticated primary tenant session
    log(
      "[seed] Generating synthetic TWD 0.00 tenant invoice for tenant-demo-001 (2026-02)...",
    );
    const invoiceRes = await fetchJsonOrThrow(
      `${apiOrigin}/api/tenant/invoices/generate`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tenantCookie}`,
          "x-tenant-id": primaryTenantId,
        },
        body: JSON.stringify({
          tenantId: primaryTenantId,
          periodStart: "2026-02-01T00:00:00Z",
          periodEnd: "2026-02-28T23:59:59Z",
        }),
      },
      "generate tenant invoice",
    );
    const invoiceData = unwrapData(invoiceRes.json);
    const invoiceId = invoiceData?.invoice_id ?? invoiceData?.invoiceId;
    const invoiceAmount = invoiceData?.amount ?? {};
    const invoiceAmountMinor =
      invoiceAmount?.amount_minor ?? invoiceAmount?.amountMinor;
    const invoiceCurrency = invoiceAmount?.currency;
    const invoiceManifestHash =
      invoiceData?.artifact_download_metadata?.manifest_hash ??
      invoiceData?.artifactDownloadMetadata?.manifestHash;
    if (!invoiceId || !invoiceManifestHash) {
      throw new Error(
        `Generated invoice missing invoiceId or manifestHash: ${JSON.stringify(invoiceData).slice(0, 400)}`,
      );
    }
    if (invoiceAmountMinor !== 0 || invoiceCurrency !== "TWD") {
      throw new Error(
        `Expected synthetic zero-amount TWD invoice (TWD 0.00), got ${invoiceCurrency} minor=${invoiceAmountMinor}`,
      );
    }

    const expiredAtBase = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const expiredInvoicePath = createSignedControlledDownloadPath({
      host: "/api/downloads",
      kind: "tenant-invoice",
      subjectId: invoiceId,
      manifestHash: invoiceManifestHash,
      signedAt: expiredAtBase,
      ttlMinutes: 15,
      signingSecret: controlledDownloadSecret,
    });

    // 9. Seed synthetic placard version & publish it via platform-admin proxy
    const placardVersionCode = `placard-sr-live-${runId}`;
    log(`[seed] Generating synthetic placard ${placardVersionCode}...`);
    const placardCreateRes = await fetchJsonOrThrow(
      `${platformOrigin}/control-plane-proxy/platform-admin/placards`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          versionCode: placardVersionCode,
          publicInfoVersionId: "public-info-demo-001",
          templateName: "sr-live-doc-001-local-template",
        }),
      },
      "create placard version",
    );
    const createdPlacard = unwrapData(placardCreateRes.json);
    const placardVersionId =
      createdPlacard?.placard_version_id ?? createdPlacard?.placardVersionId;
    if (!placardVersionId) {
      throw new Error(`Created placard missing placardVersionId`);
    }

    let publishedPlacard = createdPlacard;
    let placardManifestHash =
      publishedPlacard?.download_metadata?.manifest_hash ??
      publishedPlacard?.downloadMetadata?.manifestHash;
    if (
      !placardManifestHash &&
      !(publishedPlacard?.published_at ?? publishedPlacard?.publishedAt)
    ) {
      const placardPublishRes = await fetchJsonOrThrow(
        `${platformOrigin}/control-plane-proxy/platform-admin/placards/${encodeURIComponent(placardVersionId)}/publish`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        },
        "publish placard version",
      );
      publishedPlacard = unwrapData(placardPublishRes.json);
      placardManifestHash =
        publishedPlacard?.download_metadata?.manifest_hash ??
        publishedPlacard?.downloadMetadata?.manifestHash;
    }
    if (!placardManifestHash) {
      throw new Error(
        `Published placard missing downloadMetadata.manifestHash`,
      );
    }

    const expiredPlacardPath = createSignedControlledDownloadPath({
      host: "/downloads",
      kind: "placard",
      subjectId: placardVersionId,
      manifestHash: placardManifestHash,
      signedAt: expiredAtBase,
      ttlMinutes: 15,
      signingSecret: controlledDownloadSecret,
    });

    // 10. Seed underscore-category complaints and generate a non-empty
    // six_month_operations_summary PDF report job (mirrors live run 52902652342).
    log("[auth] Issuing local ops_user session via POST /api/auth/token...");
    const opsTokenRes = await fetchJsonOrThrow(
      `${apiOrigin}/api/auth/token`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-actor-type": "ops_user",
          "x-actor-id": "ops-local-001",
          "x-realm": "ops",
          "x-roles": "ops_user",
          "x-session-id": `local-ops-session-${runId}`,
          "x-scopes": "complaints:read,complaints:write",
        },
        body: JSON.stringify({}),
      },
      "issue ops_user session token",
    );
    const opsBearer = unwrapData(opsTokenRes.json)?.token;
    if (!opsBearer) {
      throw new Error("POST /api/auth/token (ops_user) did not return token");
    }
    secrets.push(opsBearer);

    log(
      "[seed] Creating synthetic underscore-category complaints for six_month_operations_summary PDF...",
    );
    const complaintCategories = ["fare_dispute", "driver_service"];
    const complaintCaseNos = [];
    for (const category of complaintCategories) {
      const complaintRes = await fetchJsonOrThrow(
        `${apiOrigin}/api/complaints`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${opsBearer}`,
            "idempotency-key": `sr-live-doc-complaint-${category}-${runId}`,
          },
          body: JSON.stringify({
            caseSource: "ops",
            category,
            severity: "normal",
            description: `SR Live Doc synthetic ${category} complaint (${runId})`,
          }),
        },
        `create synthetic complaint (${category})`,
      );
      const createdComplaint = unwrapData(complaintRes.json);
      const caseNo = createdComplaint?.case_no ?? createdComplaint?.caseNo;
      if (!caseNo) {
        throw new Error(
          `Created synthetic ${category} complaint missing caseNo`,
        );
      }
      complaintCaseNos.push(caseNo);
    }

    log(
      "[seed] Creating synthetic six_month_operations_summary PDF report job...",
    );
    const reportCreateRes = await fetchJsonOrThrow(
      `${platformOrigin}/control-plane-proxy/reports/jobs`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `sr-live-doc-report-${runId}`,
        },
        body: JSON.stringify({
          jobType: "six_month_operations_summary",
          format: "pdf",
        }),
      },
      "create report job",
    );
    const reportAccepted = unwrapData(reportCreateRes.json);
    const reportJobId = reportAccepted?.job_id ?? reportAccepted?.jobId;
    if (!reportJobId) {
      throw new Error(`Created report job missing jobId`);
    }

    const reportDeadline = Date.now() + 30000;
    let completedReportDetail = null;
    while (Date.now() < reportDeadline) {
      const pollRes = await fetchJsonOrThrow(
        `${platformOrigin}/control-plane-proxy/reports/${encodeURIComponent(reportJobId)}`,
        {},
        "poll report job",
      );
      const jobDetail = unwrapData(pollRes.json);
      if (jobDetail?.status === "completed") {
        completedReportDetail = jobDetail;
        break;
      }
      if (jobDetail?.status === "failed") {
        let auditDetail = "";
        try {
          const auditRes = await fetch(`${apiOrigin}/api/audit`, {
            headers: { authorization: `Bearer ${platformBearer}` },
          });
          if (auditRes.ok) {
            const auditJson = await auditRes.json();
            const items = unwrapData(auditJson)?.items ?? [];
            const failEntry = items.find(
              (item) =>
                (item?.action_name ?? item?.actionName) === "fail_report_job" &&
                (item?.resource_id ?? item?.resourceId) === reportJobId,
            );
            if (failEntry) {
              auditDetail = `: ${JSON.stringify(failEntry.new_values_summary ?? failEntry.newValuesSummary ?? failEntry)}`;
            }
          }
        } catch {
          // best-effort diagnostics only
        }
        throw new Error(`Report job ${reportJobId} failed${auditDetail}`);
      }
      await sleep(500);
    }
    if (!completedReportDetail) {
      throw new Error(`Report job ${reportJobId} did not complete in time`);
    }
    const reportRows = Array.isArray(completedReportDetail?.rows)
      ? completedReportDetail.rows
      : [];
    if (reportRows.length === 0) {
      throw new Error(
        `Report job ${reportJobId} completed with 0 rows; refusing empty report.`,
      );
    }
    for (const category of complaintCategories) {
      const hasCategory = reportRows.some((row) => {
        const map =
          row?.complaints_by_category ?? row?.complaintsByCategory ?? {};
        return typeof map?.[category] === "number" && map[category] >= 1;
      });
      if (!hasCategory) {
        throw new Error(
          `six_month_operations_summary job ${reportJobId} missing underscore complaint category "${category}" in rows.`,
        );
      }
    }
    const reportPath = `/control-plane-proxy/reports/${reportJobId}/artifact`;
    const probeArtifactRes = await fetch(`${platformOrigin}${reportPath}`);
    const probeArtifactBytes = Buffer.from(
      await probeArtifactRes.arrayBuffer(),
    );
    const probeContentType = probeArtifactRes.headers.get("content-type") ?? "";
    if (
      !probeArtifactRes.ok ||
      probeArtifactBytes.length === 0 ||
      !probeContentType.toLowerCase().includes("application/pdf")
    ) {
      throw new Error(
        `Report artifact probe failed (status=${probeArtifactRes.status}, contentType=${probeContentType}, bytes=${probeArtifactBytes.length})`,
      );
    }
    const reportColumnCount = Object.keys(reportRows[0] ?? {}).length;
    log(
      `[seed] six_month_operations_summary ready: job_id=${reportJobId} rows=${reportRows.length} columns=${reportColumnCount} bytes=${probeArtifactBytes.length} categories=${complaintCategories.join(",")}`,
    );

    // 11. Verify bank statement period exists for acme (tenant-demo-001)
    const statementPeriod = "2026-03";
    const statementPath = `/artifacts/statements/${statementPeriod}.pdf`;
    Object.assign(syntheticData, {
      primary_tenant_id: primaryTenantId,
      cross_tenant_id: crossTenantId,
      bank_code: "acme",
      statement_period: statementPeriod,
      statement_path: statementPath,
      bank_signing_key_id: bankKeyId,
      bank_public_key_sha256: publicKeySha256,
      invoice_id: invoiceId,
      invoice_period: "2026-02",
      invoice_amount_minor: invoiceAmountMinor,
      invoice_currency: invoiceCurrency,
      invoice_manifest_hash: invoiceManifestHash,
      placard_version_id: placardVersionId,
      placard_version_code: placardVersionCode,
      placard_manifest_hash: placardManifestHash,
      complaint_case_nos: complaintCaseNos,
      report_job_id: reportJobId,
      report_job_type: "six_month_operations_summary",
      report_format: "pdf",
      report_row_count: reportRows.length,
      report_column_count: reportColumnCount,
      report_artifact_bytes: probeArtifactBytes.length,
      report_path: reportPath,
    });

    // 12. Validate all SR_LIVE_DOC_LIVE_* inputs before invoking Vitest
    const syntheticApiIdToken = `local-google-id-token.${randomBytes(16).toString("hex")}.${randomBytes(16).toString("hex")}`;
    secrets.push(syntheticApiIdToken);
    const liveEnv = {
      CANDIDATE_SHA: candidateSha,
      WORKFLOW_SHA: workflowSha,
      DRTS_CANDIDATE_SHA: candidateSha,
      SR_LIVE_DOC_LIVE_TARGET_ORIGIN: bankOrigin,
      SR_LIVE_DOC_LIVE_API_ORIGIN: apiOrigin,
      SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN: tenantOrigin,
      SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN: platformOrigin,
      SR_LIVE_DOC_LIVE_BANK_CODE: "acme",
      SR_LIVE_DOC_LIVE_STATEMENT_PATH: statementPath,
      SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH: expiredInvoicePath,
      SR_LIVE_DOC_LIVE_PLACARD_PATH: expiredPlacardPath,
      SR_LIVE_DOC_LIVE_REPORT_PATH: reportPath,
      SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH: publicKeyPath,
      SR_LIVE_DOC_LIVE_SESSION_COOKIE: bankFinanceCookie,
      SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER: bankOpsViewerCookie,
      SR_LIVE_DOC_TENANT_SESSION_TOKEN: tenantCookie,
      SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT: crossTenantCookie,
      SR_LIVE_DOC_ID_TOKEN_API: syntheticApiIdToken,
      SR_LIVE_DOC_ALLOW_LOCAL_LOOPBACK_NO_WIF: "true",
    };
    validateLocalAcceptanceInputs(liveEnv);

    // 13. Run the existing live-document-acceptance.test.ts directly (async so SIGINT/SIGTERM stay responsive)
    log(
      "[test] Running existing live-document-acceptance.test.ts against live local services...",
    );
    const vitestRes = await new Promise((resolveVitest) => {
      const vitestLogBuffer = [];
      let stdout = "";
      let stderr = "";
      let settled = false;
      const vitestProc = spawn(
        "pnpm",
        [
          "exec",
          "vitest",
          "run",
          LIVE_TEST_FILE,
          "--maxWorkers=1",
          "--reporter=default",
          "--reporter=json",
          `--outputFile.json=${vitestReportPath}`,
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, ...liveEnv, CI: "1" },
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      children.push({
        name: "vitest",
        proc: vitestProc,
        logBuffer: vitestLogBuffer,
      });
      const timer = setTimeout(() => {
        if (!settled) {
          notes.push("Vitest execution timed out after 480000ms.");
          killProcessGroup(vitestProc, "SIGTERM");
        }
      }, 480000);
      vitestProc.stdout.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stdout += text;
        vitestLogBuffer.push(text);
        if (vitestLogBuffer.length > 200) vitestLogBuffer.shift();
      });
      vitestProc.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stderr += text;
        vitestLogBuffer.push(text);
        if (vitestLogBuffer.length > 200) vitestLogBuffer.shift();
      });
      vitestProc.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveVitest({ status: 1, stdout, stderr: `${stderr}\n${err.message}` });
      });
      vitestProc.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveVitest({ status: code ?? 1, stdout, stderr });
      });
    });
    if (!interruptedBySignal) {
      vitestExitCode = vitestRes.status ?? 1;
    }
    logs.push(
      "[vitest:stdout]\n" +
        redactLocalAcceptanceText(vitestRes.stdout || "", secrets) +
        "\n",
    );
    logs.push(
      "[vitest:stderr]\n" +
        redactLocalAcceptanceText(vitestRes.stderr || "", secrets) +
        "\n",
    );

    if (existsSync(vitestReportPath)) {
      vitestReport = JSON.parse(readFileSync(vitestReportPath, "utf8"));
    } else if (!interruptedBySignal) {
      notes.push("Vitest did not emit JSON report file.");
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.stack || err.message : String(err);
    log(`[error] ${message}`);
    notes.push(
      `Orchestrator error: ${redactLocalAcceptanceText(err instanceof Error ? err.message : String(err), secrets)}`,
    );
  } finally {
    await cleanup();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }

  const evidence = writeOutputsOnce();
  process.exitCode = evidence?.overall_passed ? 0 : vitestExitCode || 1;
}

const isMainModule = process.argv[1] && resolve(process.argv[1]) === __filename;

if (isMainModule) {
  runLocalStackAcceptance().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
