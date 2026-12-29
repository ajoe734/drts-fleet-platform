/**
 * SR-LIVE-ENTRY-001: entry profile acceptance runner.
 *
 * Orchestrates the existing, unmodified `verify-iam-staging-live.mjs` against
 * an explicit, allowlisted deployed target plus positive, unauthenticated, and
 * authenticated forbidden (403) realm-role HTTP boundary checks driven by a
 * per-run short-lived WIF `tenant_admin` session (never a static secret or
 * fixture/demo persona). The session token stays strictly in-process (never
 * written to `GITHUB_ENV`), is revoked on pass/fail/timeout, and causes a
 * non-zero exit if revocation is not explicitly confirmed.
 *
 * Scope caveat: the short-lived WIF session proves API authorization
 * boundaries ONLY. It is NOT human browser, Google OIDC, or Cloud Run IAP
 * workforce login evidence.
 *
 * This file never contacts a network when imported for tests: `main()` — the
 * only place real subprocess/fetch calls happen — runs only when invoked
 * directly (`tsx .../entry-acceptance-runner.ts`).
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BASELINE_PERSONAS,
  redactObject,
  redactPii,
  UatEvidenceRecorder,
  type UatEvidenceBundle,
} from "../shared";
import {
  AUTHORIZED_DEV_GCP_PROJECT_ID,
  AUTHORIZED_ENTRY_ROLE,
  AUTHORIZED_TENANT_ACTOR_ID,
  AUTHORIZED_TEST_TENANT_ID,
  EntrySessionCancelledError,
  checkConflictingWorkflowsIdle,
  createGoogleAssertionSource,
  withEntryRoleSession,
  type EntrySessionOutcome,
} from "./entry-session";

const CANDIDATE_SHA_PATTERN = /^[0-9a-f]{40}$/;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const ADD_MASK_PATTERN = /::add-mask::[^\r\n]*/g;
const BEARER_PATTERN = /\bBearer\s+\S+/gi;
const SENSITIVE_KV_PATTERN =
  /(["']?(?:password|passwd|secret|apiKey|api_key|access_token|auth_token|client_secret|id_token|session_token|refresh_token)["']?\s*[:=]\s*["']?)([^"'\s&,}{]+)(["']?)/gi;
const QUERY_SECRET_PATTERN =
  /([?&](?:token|access_token|id_token|secret|apiKey|api_key|password|sig)=)([^&\s]+)/gi;
const FIXTURE_ROLE_MARKERS = ["demo", "fixture", "mock", "sample", "sandbox"];
const FIXTURE_PERSONA_NAMES = new Set(
  Object.values(BASELINE_PERSONAS).flatMap((persona) => [
    persona.key,
    ...persona.roles,
  ]),
);
const DEFAULT_BOUNDARY_TIMEOUT_MS = 15_000;

export class EntryRunnerInputError extends Error {}

export interface EntryRunnerConfig {
  candidateSha: string;
  workflowSha: string;
  apiOrigin: string;
  tenantOrigin: string;
  platformOrigin: string;
  opsOrigin: string;
  gcpProjectId: string;
  tenantId: string;
  actorId: string;
  authorizedRole: string;
  positiveRoute: string;
  positiveExpectedStatus: number;
  negativeRoute: string;
  negativeExpectedStatus: number;
  forbiddenRoute: string;
  forbiddenExpectedStatus: number;
}

export type EntryRunnerEnv = Record<string, string | undefined>;

function requireString(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new EntryRunnerInputError(
      `${name} is required and must be non-empty.`,
    );
  }
  return trimmed;
}

function requireCsv(value: string | undefined, name: string): string[] {
  const raw = requireString(value, name);
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (items.length === 0) {
    throw new EntryRunnerInputError(`${name} must contain at least one entry.`);
  }
  return items;
}

function requireAllowedOrigin(
  value: string | undefined,
  name: string,
  allowedTargets: string[],
): string {
  const origin = requireString(value, name).replace(/\/$/, "");
  if (!allowedTargets.includes(origin)) {
    throw new EntryRunnerInputError(
      `${name} "${origin}" is not present in DRTS_LIVE_ENTRY_ALLOWED_TARGETS. Live acceptance never falls back to a historical staging default.`,
    );
  }
  return origin;
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function resolveSameOriginRouteUrl(
  apiOrigin: string,
  route: string,
  name: string,
): URL {
  let baseUrl: URL;
  try {
    baseUrl = new URL(apiOrigin);
  } catch {
    throw new EntryRunnerInputError(
      `DRTS_LIVE_ENTRY_API_ORIGIN must be a valid URL, got: "${apiOrigin}"`,
    );
  }
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new EntryRunnerInputError(
      `DRTS_LIVE_ENTRY_API_ORIGIN must use http or https protocol, got: "${apiOrigin}"`,
    );
  }

  if (route.length === 0) {
    throw new EntryRunnerInputError(
      `${name} is required and must be non-empty.`,
    );
  }
  if (!route.startsWith("/") || route.startsWith("//")) {
    throw new EntryRunnerInputError(
      `${name} must be a single-slash same-origin path (no absolute URL or double-slash prefix), got: "${route}"`,
    );
  }
  if (route.includes("\\")) {
    throw new EntryRunnerInputError(
      `${name} must not contain backslashes, got: "${route}"`,
    );
  }
  if (hasAsciiControlChar(route)) {
    throw new EntryRunnerInputError(
      `${name} must not contain ASCII control characters, got: "${route}"`,
    );
  }

  let resolved: URL;
  try {
    resolved = new URL(route, baseUrl);
  } catch {
    throw new EntryRunnerInputError(
      `${name} could not be resolved against API origin, got: "${route}"`,
    );
  }
  if (
    resolved.origin !== baseUrl.origin ||
    resolved.username !== "" ||
    resolved.password !== ""
  ) {
    throw new EntryRunnerInputError(
      `${name} "${route}" resolved to origin "${resolved.origin}", expected API origin "${baseUrl.origin}".`,
    );
  }
  return resolved;
}

function requireSameOriginRoute(
  value: string | undefined,
  name: string,
  apiOrigin: string,
): string {
  const route = requireString(value, name);
  resolveSameOriginRouteUrl(apiOrigin, route, name);
  return route;
}

function parseHttpStatusCode(value: string | undefined, name: string): number {
  const raw = requireString(value, name);
  if (!/^\d{3}$/.test(raw)) {
    throw new EntryRunnerInputError(
      `${name} must be a valid HTTP status code, got: ${raw}`,
    );
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 100 || parsed > 599) {
    throw new EntryRunnerInputError(
      `${name} must be a valid HTTP status code, got: ${raw}`,
    );
  }
  return parsed;
}

function requirePositiveExpectedStatus(
  value: string | undefined,
  name: string,
): number {
  const status = parseHttpStatusCode(value, name);
  if (status < 200 || status > 299) {
    throw new EntryRunnerInputError(
      `${name} must be a 2xx HTTP status code (200-299), got: ${status}`,
    );
  }
  return status;
}

function requireNegativeExpectedStatus(
  value: string | undefined,
  name: string,
): number {
  const status = parseHttpStatusCode(value, name);
  if (status !== 401 && status !== 403) {
    throw new EntryRunnerInputError(
      `${name} must be HTTP status code 401 or 403, got: ${status}`,
    );
  }
  return status;
}

function requireForbiddenExpectedStatus(
  value: string | undefined,
  name: string,
): number {
  if (value === undefined) {
    return 403;
  }
  const status = parseHttpStatusCode(value, name);
  if (status !== 403) {
    throw new EntryRunnerInputError(
      `${name} must be HTTP status code 403, got: ${status}`,
    );
  }
  return status;
}

function assertExpectedStatusConfig(config: EntryRunnerConfig): void {
  if (
    !Number.isInteger(config.positiveExpectedStatus) ||
    config.positiveExpectedStatus < 200 ||
    config.positiveExpectedStatus > 299
  ) {
    throw new EntryRunnerInputError(
      `DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS must be a 2xx HTTP status code (200-299), got: ${config.positiveExpectedStatus}`,
    );
  }
  if (
    config.negativeExpectedStatus !== 401 &&
    config.negativeExpectedStatus !== 403
  ) {
    throw new EntryRunnerInputError(
      `DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS must be HTTP status code 401 or 403, got: ${config.negativeExpectedStatus}`,
    );
  }
  if (config.forbiddenExpectedStatus !== 403) {
    throw new EntryRunnerInputError(
      `DRTS_LIVE_ENTRY_FORBIDDEN_EXPECTED_STATUS must be HTTP status code 403, got: ${config.forbiddenExpectedStatus}`,
    );
  }
}

/**
 * Redacts explicit session secrets, workflow mask commands, JWTs, bearer
 * headers, ALL email addresses (before `redactPii` can retain domain parts),
 * and secret/password key-value pairs.
 */
export function redactEntrySecrets(
  text: string,
  extraSecrets: readonly string[] = [],
): string {
  let result = text;
  const sortedSecrets = [
    ...new Set(extraSecrets.filter((s) => s.length > 0)),
  ].sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    result = result.split(secret).join("[REDACTED_SECRET]");
  }
  result = result.replace(ADD_MASK_PATTERN, "[REDACTED_MASK]");
  result = result.replace(JWT_PATTERN, "[REDACTED_JWT]");
  result = result.replace(BEARER_PATTERN, "Bearer [REDACTED_TOKEN]");
  result = result.replace(EMAIL_PATTERN, "[REDACTED_EMAIL]");
  result = result.replace(QUERY_SECRET_PATTERN, "$1[REDACTED]");
  result = result.replace(
    SENSITIVE_KV_PATTERN,
    (_match, prefix: string, _secret: string, suffix: string) =>
      `${prefix}[REDACTED]${suffix}`,
  );
  return redactPii(result);
}

/**
 * Fail-closed check ensuring serialized logs or evidence bundles never carry
 * any tracked secret, JWT, email address, or GitHub Actions mask line.
 */
export function assertEvidenceHasNoSecrets(
  serialized: string,
  forbiddenSecrets: readonly string[] = [],
): void {
  for (const secret of forbiddenSecrets) {
    if (secret.length > 0 && serialized.includes(secret)) {
      throw new Error(
        "Entry acceptance evidence contains an unredacted tracked secret.",
      );
    }
  }
  if (new RegExp(JWT_PATTERN.source).test(serialized)) {
    throw new Error("Entry acceptance evidence contains an unredacted JWT.");
  }
  if (new RegExp(EMAIL_PATTERN.source).test(serialized)) {
    throw new Error(
      "Entry acceptance evidence contains an unredacted email address.",
    );
  }
  if (new RegExp(ADD_MASK_PATTERN.source).test(serialized)) {
    throw new Error(
      "Entry acceptance evidence contains a GitHub Actions ::add-mask:: directive.",
    );
  }
}

function assertNotFixtureRole(role: string): void {
  const lowered = role.toLowerCase();
  if (
    FIXTURE_PERSONA_NAMES.has(role) ||
    FIXTURE_ROLE_MARKERS.some((marker) => lowered.includes(marker))
  ) {
    throw new EntryRunnerInputError(
      `DRTS_LIVE_ENTRY_AUTHORIZED_ROLE "${role}" looks like a fixture/demo persona; live-mode entry acceptance requires a real deployment-issued role, not a UAT fixture.`,
    );
  }
}

export function validateEntryRunnerInputs(
  env: EntryRunnerEnv,
): EntryRunnerConfig {
  const candidateSha = requireString(
    env.DRTS_CANDIDATE_SHA,
    "DRTS_CANDIDATE_SHA",
  );
  if (!CANDIDATE_SHA_PATTERN.test(candidateSha)) {
    throw new EntryRunnerInputError(
      `DRTS_CANDIDATE_SHA must be a full 40-character lowercase commit SHA, got: "${candidateSha}"`,
    );
  }
  const workflowSha = requireString(env.WORKFLOW_SHA, "WORKFLOW_SHA");

  const allowedTargets = requireCsv(
    env.DRTS_LIVE_ENTRY_ALLOWED_TARGETS,
    "DRTS_LIVE_ENTRY_ALLOWED_TARGETS",
  ).map((origin) => origin.replace(/\/$/, ""));
  const apiOrigin = requireAllowedOrigin(
    env.DRTS_LIVE_ENTRY_API_ORIGIN,
    "DRTS_LIVE_ENTRY_API_ORIGIN",
    allowedTargets,
  );
  const tenantOrigin = requireAllowedOrigin(
    env.DRTS_LIVE_ENTRY_TENANT_ORIGIN,
    "DRTS_LIVE_ENTRY_TENANT_ORIGIN",
    allowedTargets,
  );
  const platformOrigin = requireAllowedOrigin(
    env.DRTS_LIVE_ENTRY_PLATFORM_ORIGIN,
    "DRTS_LIVE_ENTRY_PLATFORM_ORIGIN",
    allowedTargets,
  );
  const opsOrigin = requireAllowedOrigin(
    env.DRTS_LIVE_ENTRY_OPS_ORIGIN,
    "DRTS_LIVE_ENTRY_OPS_ORIGIN",
    allowedTargets,
  );

  const gcpProjectId = requireString(
    env.DEV_GCP_PROJECT_ID,
    "DEV_GCP_PROJECT_ID",
  );
  if (gcpProjectId !== AUTHORIZED_DEV_GCP_PROJECT_ID) {
    throw new EntryRunnerInputError(
      "DEV_GCP_PROJECT_ID is outside the authorized shared dev project.",
    );
  }
  const tenantId = requireString(
    env.DRTS_LIVE_ENTRY_TEST_TENANT_ID,
    "DRTS_LIVE_ENTRY_TEST_TENANT_ID",
  );
  if (tenantId !== AUTHORIZED_TEST_TENANT_ID) {
    throw new EntryRunnerInputError(
      "DRTS_LIVE_ENTRY_TEST_TENANT_ID is outside the authorized pre-registered test tenant.",
    );
  }
  const actorId = requireString(
    env.DRTS_LIVE_ENTRY_TENANT_ACTOR_ID,
    "DRTS_LIVE_ENTRY_TENANT_ACTOR_ID",
  );
  if (actorId !== AUTHORIZED_TENANT_ACTOR_ID) {
    throw new EntryRunnerInputError(
      "DRTS_LIVE_ENTRY_TENANT_ACTOR_ID is outside the authorized pre-registered tenant_admin grant.",
    );
  }

  const authorizedRoles = requireCsv(
    env.DRTS_LIVE_ENTRY_AUTHORIZED_ROLES,
    "DRTS_LIVE_ENTRY_AUTHORIZED_ROLES",
  );
  const authorizedRole = requireString(
    env.DRTS_LIVE_ENTRY_AUTHORIZED_ROLE,
    "DRTS_LIVE_ENTRY_AUTHORIZED_ROLE",
  );
  assertNotFixtureRole(authorizedRole);
  if (!authorizedRoles.includes(authorizedRole)) {
    throw new EntryRunnerInputError(
      `DRTS_LIVE_ENTRY_AUTHORIZED_ROLE "${authorizedRole}" is not present in the explicit DRTS_LIVE_ENTRY_AUTHORIZED_ROLES allowlist for this run.`,
    );
  }
  if (authorizedRole !== AUTHORIZED_ENTRY_ROLE) {
    throw new EntryRunnerInputError(
      `DRTS_LIVE_ENTRY_AUTHORIZED_ROLE must be "${AUTHORIZED_ENTRY_ROLE}" for the existing pre-registered WIF grant.`,
    );
  }

  const positiveRoute = requireSameOriginRoute(
    env.DRTS_LIVE_ENTRY_POSITIVE_ROUTE,
    "DRTS_LIVE_ENTRY_POSITIVE_ROUTE",
    apiOrigin,
  );
  const positiveExpectedStatus = requirePositiveExpectedStatus(
    env.DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS,
    "DRTS_LIVE_ENTRY_POSITIVE_EXPECTED_STATUS",
  );
  const negativeRoute = requireSameOriginRoute(
    env.DRTS_LIVE_ENTRY_NEGATIVE_ROUTE,
    "DRTS_LIVE_ENTRY_NEGATIVE_ROUTE",
    apiOrigin,
  );
  const negativeExpectedStatus = requireNegativeExpectedStatus(
    env.DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS,
    "DRTS_LIVE_ENTRY_NEGATIVE_EXPECTED_STATUS",
  );
  const forbiddenRoute = requireSameOriginRoute(
    env.DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE,
    "DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE",
    apiOrigin,
  );
  const forbiddenExpectedStatus = requireForbiddenExpectedStatus(
    env.DRTS_LIVE_ENTRY_FORBIDDEN_EXPECTED_STATUS,
    "DRTS_LIVE_ENTRY_FORBIDDEN_EXPECTED_STATUS",
  );

  return {
    candidateSha,
    workflowSha,
    apiOrigin,
    tenantOrigin,
    platformOrigin,
    opsOrigin,
    gcpProjectId,
    tenantId,
    actorId,
    authorizedRole,
    positiveRoute,
    positiveExpectedStatus,
    negativeRoute,
    negativeExpectedStatus,
    forbiddenRoute,
    forbiddenExpectedStatus,
  };
}

export interface VerifierRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type VerifierInvoker = (
  config: EntryRunnerConfig,
  signal?: AbortSignal,
) => Promise<VerifierRunResult>;

export interface RoleBoundaryResult {
  positiveStatus: number;
  negativeStatus: number;
  forbiddenStatus: number;
  deployedCandidateSha: string | null;
}

export type RoleBoundaryChecker = (
  config: EntryRunnerConfig,
  sessionToken: string,
  signal?: AbortSignal,
) => Promise<RoleBoundaryResult>;

export type EntrySessionExecutor = (
  config: EntryRunnerConfig,
  work: (
    sessionToken: string,
    signal: AbortSignal,
  ) => Promise<RoleBoundaryResult>,
) => Promise<EntrySessionOutcome<RoleBoundaryResult>>;

export interface EntryRunnerDeps {
  invokeVerifier: VerifierInvoker;
  checkRoleBoundary: RoleBoundaryChecker;
  withSession: EntrySessionExecutor;
  recorder: UatEvidenceRecorder;
  abortSignal?: AbortSignal | undefined;
}

export interface EntryRunnerResult {
  status: "passed" | "failed";
  reasons: string[];
  evidence: UatEvidenceBundle;
  trackedSecrets: string[];
}

// verify-iam-staging-live.mjs's own console section headers. Requiring every
// one of these to be present is how a partial/skip result (e.g. the
// subprocess crashing mid-run) is distinguished from a genuine full pass.
const REQUIRED_VERIFIER_MARKERS = [
  "Proving Live Cloud API Health",
  "Proving Live Strict Unauthenticated Rejection",
  "Proving Live Tenant Console Session Boundary",
  "Proving Live Tenant Console OIDC Authorization Initiation",
  "Proving Live Tenant Console Mutating CSRF",
  "Proving Live Platform Admin & Ops Console Workforce Gateways",
  "Proving Live Zero Sensitive Secret",
];

const VERIFIER_SUMMARY_PATTERN =
  /Live Staging Verification Complete: (\d+) assertions passed, (\d+) failures\./;

export async function runEntryAcceptance(
  config: EntryRunnerConfig,
  deps: EntryRunnerDeps,
): Promise<EntryRunnerResult> {
  const positiveUrl = resolveSameOriginRouteUrl(
    config.apiOrigin,
    config.positiveRoute,
    "DRTS_LIVE_ENTRY_POSITIVE_ROUTE",
  );
  const negativeUrl = resolveSameOriginRouteUrl(
    config.apiOrigin,
    config.negativeRoute,
    "DRTS_LIVE_ENTRY_NEGATIVE_ROUTE",
  );
  const forbiddenUrl = resolveSameOriginRouteUrl(
    config.apiOrigin,
    config.forbiddenRoute,
    "DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE",
  );
  assertExpectedStatusConfig(config);

  const reasons: string[] = [];
  deps.recorder.setCandidateSha(config.candidateSha);
  deps.recorder.recordRole(config.authorizedRole);
  deps.recorder.recordLiveLimitation(
    "human_browser_login",
    "Per-run short-lived WIF tenant_admin session only proves API authorization boundaries; human browser, Google OIDC, and Cloud Run IAP login remain uncovered here and rely on journey receipts / human verification.",
  );

  if (config.workflowSha !== config.candidateSha) {
    reasons.push(
      `Checked-out workflow SHA "${config.workflowSha}" does not match the requested candidate SHA "${config.candidateSha}".`,
    );
  }

  const verifierResult = deps.abortSignal
    ? await deps.invokeVerifier(config, deps.abortSignal)
    : await deps.invokeVerifier(config);
  const verifierStdoutForChecks = verifierResult.stdout;
  const verifierStderrRaw = verifierResult.stderr;

  if (verifierResult.exitCode !== 0) {
    reasons.push(
      `verify-iam-staging-live.mjs exited with code ${verifierResult.exitCode} (live IAM checks failed).`,
    );
  }

  const missingMarkers = REQUIRED_VERIFIER_MARKERS.filter(
    (marker) => !verifierStdoutForChecks.includes(marker),
  );
  if (missingMarkers.length > 0) {
    reasons.push(
      `verify-iam-staging-live.mjs produced a partial/skipped result; missing checks: ${missingMarkers.join("; ")}.`,
    );
  }

  const summaryMatch = verifierStdoutForChecks.match(VERIFIER_SUMMARY_PATTERN);
  if (!summaryMatch) {
    reasons.push(
      "verify-iam-staging-live.mjs did not print a completion summary; treating the run as incomplete/skipped.",
    );
  } else {
    const passedAssertions = Number(summaryMatch[1]);
    const failedAssertions = Number(summaryMatch[2]);
    if (!Number.isInteger(passedAssertions) || passedAssertions <= 0) {
      reasons.push(
        `verify-iam-staging-live.mjs reported ${summaryMatch[1]} passed assertion(s); at least 1 passing assertion is required.`,
      );
    }
    if (!Number.isInteger(failedAssertions) || failedAssertions > 0) {
      reasons.push(
        `verify-iam-staging-live.mjs reported ${summaryMatch[2]} failing assertion(s).`,
      );
    }
  }

  const sessionOutcome: EntrySessionOutcome<RoleBoundaryResult> = deps
    .abortSignal?.aborted
    ? {
        value: undefined,
        sessionIssued: false,
        revocationConfirmed: false,
        timedOut: false,
        cancelled: true,
        workError: new EntrySessionCancelledError(
          "Entry acceptance interrupted by termination signal before session issuance.",
        ),
        revocationError: null,
        trackedSecrets: [],
      }
    : await deps.withSession(config, (sessionToken, signal) =>
        deps.checkRoleBoundary(config, sessionToken, signal),
      );
  const trackedSecrets = [...sessionOutcome.trackedSecrets];

  deps.recorder.recordConsole(
    "info",
    redactEntrySecrets(verifierStdoutForChecks, trackedSecrets),
  );
  if (verifierStderrRaw.trim().length > 0) {
    deps.recorder.recordConsole(
      "warn",
      redactEntrySecrets(verifierStderrRaw, trackedSecrets),
    );
  }

  if (sessionOutcome.sessionIssued) {
    deps.recorder.recordConsole(
      sessionOutcome.revocationConfirmed ? "info" : "error",
      sessionOutcome.revocationConfirmed
        ? "Short-lived entry session lifecycle: issued=true, revocation_confirmed=true (token omitted)."
        : "Short-lived entry session lifecycle: issued=true, revocation_confirmed=false (token omitted).",
    );
  }

  if (sessionOutcome.value) {
    const boundary = sessionOutcome.value;
    deps.recorder.recordHttpCall({
      method: "GET",
      url: positiveUrl.toString(),
      statusCode: boundary.positiveStatus,
      durationMs: 0,
      actorRole: config.authorizedRole,
    });
    deps.recorder.recordHttpCall({
      method: "GET",
      url: negativeUrl.toString(),
      statusCode: boundary.negativeStatus,
      durationMs: 0,
      actorRole: "unauthenticated",
    });
    deps.recorder.recordHttpCall({
      method: "GET",
      url: forbiddenUrl.toString(),
      statusCode: boundary.forbiddenStatus,
      durationMs: 0,
      actorRole: `${config.authorizedRole}:forbidden`,
    });
    deps.recorder.recordConsole(
      "info",
      redactEntrySecrets(
        `Unauthenticated rejection check: GET ${config.negativeRoute} -> HTTP ${boundary.negativeStatus} (expected ${config.negativeExpectedStatus})`,
        trackedSecrets,
      ),
    );
    deps.recorder.recordConsole(
      "info",
      redactEntrySecrets(
        `Authenticated forbidden check (${config.authorizedRole}): GET ${config.forbiddenRoute} -> HTTP ${boundary.forbiddenStatus} (expected ${config.forbiddenExpectedStatus})`,
        trackedSecrets,
      ),
    );

    if (boundary.positiveStatus !== config.positiveExpectedStatus) {
      reasons.push(
        `Authorized role "${config.authorizedRole}" received HTTP ${boundary.positiveStatus} on ${config.positiveRoute}, expected ${config.positiveExpectedStatus}.`,
      );
    }
    if (boundary.negativeStatus !== config.negativeExpectedStatus) {
      reasons.push(
        `Unauthenticated negative-boundary request to ${config.negativeRoute} received HTTP ${boundary.negativeStatus}, expected ${config.negativeExpectedStatus}.`,
      );
    }
    if (boundary.forbiddenStatus !== config.forbiddenExpectedStatus) {
      reasons.push(
        `Authenticated role "${config.authorizedRole}" forbidden-boundary request to ${config.forbiddenRoute} received HTTP ${boundary.forbiddenStatus}, expected ${config.forbiddenExpectedStatus}.`,
      );
    }
    if (boundary.deployedCandidateSha !== config.candidateSha) {
      reasons.push(
        `Deployed candidate SHA header reported "${boundary.deployedCandidateSha ?? "(missing)"}", expected "${config.candidateSha}".`,
      );
    }
  } else if (sessionOutcome.cancelled) {
    reasons.push(
      "Short-lived entry acceptance interrupted by termination signal; failing closed.",
    );
  } else if (sessionOutcome.timedOut) {
    reasons.push(
      "Short-lived entry role-boundary check timed out; failing closed.",
    );
  } else if (sessionOutcome.workError) {
    reasons.push(
      redactEntrySecrets(
        `Short-lived entry session failed: ${sessionOutcome.workError.message}`,
        trackedSecrets,
      ),
    );
  } else {
    reasons.push(
      "Short-lived entry role-boundary check returned no result; failing closed.",
    );
  }

  if (sessionOutcome.sessionIssued && !sessionOutcome.revocationConfirmed) {
    reasons.push(
      "Short-lived entry session revocation was not confirmed; failing closed.",
    );
  }

  if (
    deps.abortSignal?.aborted &&
    !sessionOutcome.cancelled &&
    !reasons.some((r) => r.includes("interrupted by termination signal"))
  ) {
    reasons.push(
      "Short-lived entry acceptance interrupted by termination signal; failing closed.",
    );
  }

  const redactedReasons = reasons.map((reason) =>
    redactEntrySecrets(reason, trackedSecrets),
  );
  for (const reason of redactedReasons) {
    deps.recorder.recordError(reason);
  }

  const status: "passed" | "failed" =
    redactedReasons.length === 0 ? "passed" : "failed";
  const finalized = deps.recorder.finalize(status);
  const sanitizedEvidence = JSON.parse(
    redactEntrySecrets(JSON.stringify(redactObject(finalized)), trackedSecrets),
  ) as UatEvidenceBundle;
  assertEvidenceHasNoSecrets(JSON.stringify(sanitizedEvidence), trackedSecrets);

  return {
    status,
    reasons: redactedReasons,
    evidence: sanitizedEvidence,
    trackedSecrets,
  };
}

const VERIFIER_STRIPPED_ENV_KEYS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "DRTS_LIVE_ENTRY_WIF_FEDERATED_TOKEN",
  "DRTS_LIVE_ENTRY_WIF_SERVICE_ACCOUNT",
] as const;

export function buildVerifierEnv(
  env: EntryRunnerEnv = process.env,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  for (const key of VERIFIER_STRIPPED_ENV_KEYS) {
    delete childEnv[key];
  }
  return childEnv;
}

async function realInvokeVerifier(
  config: EntryRunnerConfig,
  signal?: AbortSignal,
): Promise<VerifierRunResult> {
  if (signal?.aborted) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "Aborted by termination signal before verifier start.",
    };
  }
  const scriptPath = resolve(
    process.cwd(),
    "operations/verification/verify-iam-staging-live.mjs",
  );
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [
        scriptPath,
        "--sha",
        config.candidateSha,
        "--api-origin",
        config.apiOrigin,
        "--tenant-origin",
        config.tenantOrigin,
        "--platform-origin",
        config.platformOrigin,
        "--ops-origin",
        config.opsOrigin,
      ],
      { env: buildVerifierEnv(process.env) },
    );
    const onAbort = () => {
      child.kill("SIGTERM");
    };
    const cleanup = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      cleanup();
      rejectPromise(err);
    });
    child.on("close", (exitCode) => {
      cleanup();
      resolvePromise({ exitCode: exitCode ?? 1, stdout, stderr });
    });
  });
}

export async function realCheckRoleBoundary(
  config: EntryRunnerConfig,
  sessionToken: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<RoleBoundaryResult> {
  const positiveUrl = resolveSameOriginRouteUrl(
    config.apiOrigin,
    config.positiveRoute,
    "DRTS_LIVE_ENTRY_POSITIVE_ROUTE",
  );
  const negativeUrl = resolveSameOriginRouteUrl(
    config.apiOrigin,
    config.negativeRoute,
    "DRTS_LIVE_ENTRY_NEGATIVE_ROUTE",
  );
  const forbiddenUrl = resolveSameOriginRouteUrl(
    config.apiOrigin,
    config.forbiddenRoute,
    "DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE",
  );

  const requestSignal = signal
    ? AbortSignal.any([
        signal,
        AbortSignal.timeout(DEFAULT_BOUNDARY_TIMEOUT_MS),
      ])
    : AbortSignal.timeout(DEFAULT_BOUNDARY_TIMEOUT_MS);

  const positiveRes = await fetchImpl(positiveUrl, {
    headers: { authorization: `Bearer ${sessionToken}` },
    redirect: "manual",
    signal: requestSignal,
  });
  const negativeRes = await fetchImpl(negativeUrl, {
    redirect: "manual",
    signal: requestSignal,
  });
  const forbiddenRes = await fetchImpl(forbiddenUrl, {
    headers: { authorization: `Bearer ${sessionToken}` },
    redirect: "manual",
    signal: requestSignal,
  });
  return {
    positiveStatus: positiveRes.status,
    negativeStatus: negativeRes.status,
    forbiddenStatus: forbiddenRes.status,
    deployedCandidateSha: positiveRes.headers.get("x-drts-candidate-sha"),
  };
}

async function main(): Promise<void> {
  const config = validateEntryRunnerInputs(process.env);
  if (process.env.GITHUB_ACTIONS !== "true") {
    throw new EntryRunnerInputError(
      "Hosted runner (GITHUB_ACTIONS=true) is required for live entry acceptance.",
    );
  }
  const mask = (value: string) => {
    console.log(
      `::add-mask::${value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`,
    );
  };
  const serviceAccount = requireString(
    process.env.DRTS_LIVE_ENTRY_WIF_SERVICE_ACCOUNT,
    "DRTS_LIVE_ENTRY_WIF_SERVICE_ACCOUNT",
  );
  const federatedToken = requireString(
    process.env.DRTS_LIVE_ENTRY_WIF_FEDERATED_TOKEN,
    "DRTS_LIVE_ENTRY_WIF_FEDERATED_TOKEN",
  );
  const repository = requireString(
    process.env.GITHUB_REPOSITORY,
    "GITHUB_REPOSITORY",
  );
  const ghToken = requireString(process.env.GH_TOKEN, "GH_TOKEN");

  const shutdownController = new AbortController();
  const handleSignal = (sig: NodeJS.Signals) => {
    if (!shutdownController.signal.aborted) {
      shutdownController.abort(
        new EntrySessionCancelledError(
          `Entry acceptance interrupted by ${sig}.`,
        ),
      );
    }
  };
  const onSigint = () => handleSignal("SIGINT");
  const onSigterm = () => handleSignal("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  const recorder = new UatEvidenceRecorder({
    taskId: "sr-live-entry-001",
    candidateSha: config.candidateSha,
  });
  let result: EntryRunnerResult;
  try {
    result = await runEntryAcceptance(config, {
      invokeVerifier: realInvokeVerifier,
      checkRoleBoundary: (cfg, sessionToken, signal) =>
        realCheckRoleBoundary(cfg, sessionToken, fetch, signal),
      abortSignal: shutdownController.signal,
      withSession: (cfg, work) =>
        withEntryRoleSession(
          cfg,
          {
            fetch,
            mask,
            checkOverlap: () =>
              checkConflictingWorkflowsIdle({
                repository,
                ghToken,
                fetchImpl: fetch,
                mask,
              }),
            assertions: () =>
              createGoogleAssertionSource(
                cfg.apiOrigin,
                serviceAccount,
                federatedToken,
                mask,
                fetch,
              ),
          },
          work,
          { abortSignal: shutdownController.signal },
        ),
      recorder,
    });
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }

  const evidenceOutputPath = resolve(
    process.env.DRTS_LIVE_ENTRY_EVIDENCE_PATH?.trim() ||
      ".artifacts/live-entry-acceptance/evidence-entry.json",
  );
  const serializedEvidence = redactEntrySecrets(
    JSON.stringify(result.evidence, null, 2),
    result.trackedSecrets,
  );
  assertEvidenceHasNoSecrets(serializedEvidence, result.trackedSecrets);
  mkdirSync(dirname(evidenceOutputPath), { recursive: true });
  writeFileSync(evidenceOutputPath, `${serializedEvidence}\n`, "utf-8");

  const summaryLines = [
    `Entry acceptance status: ${result.status}`,
    ...result.reasons.map((reason) => `  [FAIL] ${reason}`),
  ].join("\n");
  const redactedSummary = redactEntrySecrets(
    summaryLines,
    result.trackedSecrets,
  );
  assertEvidenceHasNoSecrets(redactedSummary, result.trackedSecrets);

  const executionLogPath =
    process.env.DRTS_LIVE_ENTRY_EXECUTION_LOG_PATH?.trim();
  if (executionLogPath) {
    const resolvedLogPath = resolve(executionLogPath);
    mkdirSync(dirname(resolvedLogPath), { recursive: true });
    appendFileSync(resolvedLogPath, `${redactedSummary}\n`, "utf-8");
  }

  console.log(`Entry acceptance status: ${result.status}`);
  for (const reason of result.reasons) {
    console.error(`  [FAIL] ${reason}`);
  }
  process.exitCode =
    result.status === "passed" && !shutdownController.signal.aborted ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main().catch((err: unknown) => {
    const message = redactEntrySecrets(
      err instanceof Error ? err.message : String(err),
    );
    console.error(`Entry acceptance runner crashed: ${message}`);
    process.exitCode = 1;
  });
}
