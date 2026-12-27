/**
 * SR-LIVE-ENTRY-001: per-run short-lived tenant_admin session lifecycle for
 * the live entry acceptance profile (API authorization boundary checks only).
 *
 * Adapted from `tests/e2e/system-remediation/sr-live-mail-001/`:
 * - `fresh-assertion.ts`: mints distinct Google-signed OIDC ID tokens via
 *   IAM Credentials `generateIdToken` using the runner's original WIF
 *   federated identity (no self-impersonation grant required).
 * - `session-bootstrap.ts`: exchanges the assertion at `POST /api/auth/token`
 *   for the pre-registered shared-dev `(tenantId, "tenant_admin", actorId)`
 *   tuple and verifies it via `GET /api/auth/session`.
 * - `session-teardown.ts`: revokes the issued session via `POST /api/auth/logout`
 *   and requires `{ data: { revoked: true, logged_out: true } }`.
 * - `deployment-guard.py`: refuses session issuance while `deploy-dev.yml` or
 *   mail/document acceptance workflows that share this test identity are
 *   active or scheduled.
 *
 * Differences from sr-live-mail-001:
 * - The session token stays strictly IN-PROCESS and is NEVER written to
 *   `GITHUB_ENV` or `GITHUB_OUTPUT`.
 * - Explicitly refuses `drts-dev-live-map-observer@*` and `drts-dev-live-map@*`.
 * - Always attempts revocation in `finally` (success, failure, timeout, or
 *   partial mint failure) and reports `revocationConfirmed: false` whenever
 *   revocation is not explicitly confirmed so the runner exits non-zero.
 * - Proves API authorization boundaries ONLY; NEVER counts as human browser,
 *   Google OIDC, or Cloud Run IAP workforce login evidence.
 *
 * This module makes zero network calls on import; real HTTP calls occur only
 * inside invoked functions with injected or default `fetch` and `main()`.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const AUTHORIZED_DEV_GCP_PROJECT_ID = "drts-dev-devcc-20260825";
export const AUTHORIZED_TEST_TENANT_ID = "10000000-0000-0000-0000-000000000201";
export const AUTHORIZED_TENANT_ACTOR_ID =
  "10000000-0000-0000-0000-000000000901";
export const AUTHORIZED_ENTRY_ROLE = "tenant_admin";

export const CONFLICTING_WORKFLOWS = [
  "deploy-dev.yml",
  "live-mail-acceptance.yml",
  "live-invoice-mail-acceptance.yml",
  "live-document-acceptance.yml",
] as const;

export const ACTIVE_WORKFLOW_RUN_STATUSES = [
  "in_progress",
  "queued",
  "waiting",
  "pending",
  "requested",
] as const;

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PROJECT_SERVICE_ACCOUNT_PATTERN =
  /^[a-z0-9-]+@drts-dev-devcc-20260825\.iam\.gserviceaccount\.com$/;
const FORBIDDEN_MAP_SERVICE_ACCOUNT_PREFIXES = [
  "drts-dev-live-map-observer@",
  "drts-dev-live-map@",
] as const;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_WORK_TIMEOUT_MS = 30_000;

export class EntrySessionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EntrySessionInputError";
  }
}

export class EntrySessionOverlapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EntrySessionOverlapError";
  }
}

export class EntryAssertionReplayError extends Error {
  constructor(message = "Google assertion already consumed") {
    super(message);
    this.name = "EntryAssertionReplayError";
  }
}

export class EntrySessionTimeoutError extends Error {
  constructor(message = "Entry session work timed out") {
    super(message);
    this.name = "EntrySessionTimeoutError";
  }
}

export class EntrySessionCancelledError extends Error {
  constructor(message = "Entry session interrupted by termination signal") {
    super(message);
    this.name = "EntrySessionCancelledError";
  }
}

export class EntrySessionRevocationError extends Error {
  constructor(message = "Entry session revocation was not confirmed") {
    super(message);
    this.name = "EntrySessionRevocationError";
  }
}

function isAbortTimeoutError(error: unknown): boolean {
  if (error instanceof EntrySessionTimeoutError) return true;
  if (error instanceof Error && error.name === "TimeoutError") return true;
  if (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    error.name === "TimeoutError"
  ) {
    return true;
  }
  return false;
}

function combineRequestSignal(
  abortSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  return abortSignal
    ? AbortSignal.any([abortSignal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
}

function throwIfAborted(abortSignal: AbortSignal | undefined): void {
  if (abortSignal?.aborted) {
    throw abortSignal.reason instanceof EntrySessionCancelledError
      ? abortSignal.reason
      : new EntrySessionCancelledError(
          "Entry session interrupted by termination signal",
        );
  }
}

export type EntrySessionStage =
  | "input-validation"
  | "overlap-guard"
  | "candidate-preflight"
  | "assertion-configuration"
  | "assertion-mint"
  | "assertion-validation"
  | "token-exchange"
  | "token-validation"
  | "session-request"
  | "session-validation"
  | "work"
  | "revocation";

function safeErrorClass(error: unknown): string {
  if (error instanceof EntrySessionInputError) return "EntrySessionInputError";
  if (error instanceof EntrySessionOverlapError)
    return "EntrySessionOverlapError";
  if (error instanceof EntryAssertionReplayError)
    return "EntryAssertionReplayError";
  if (error instanceof EntrySessionCancelledError)
    return "EntrySessionCancelledError";
  if (error instanceof EntrySessionTimeoutError)
    return "EntrySessionTimeoutError";
  if (isAbortTimeoutError(error)) return "TimeoutError";
  if (error instanceof EntrySessionRevocationError)
    return "EntrySessionRevocationError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof Error) return "Error";
  return "UnknownThrownValue";
}

// Never include upstream message, stack, response body, token, email, or password.
export class EntrySessionError extends Error {
  constructor(
    readonly stage: EntrySessionStage,
    error: unknown,
  ) {
    super(
      `Entry session failed; stage=${stage}; error_class=${safeErrorClass(error)}; credential details omitted.`,
    );
    this.name = "EntrySessionError";
  }
}

export interface EntrySessionConfig {
  apiOrigin: string;
  candidateSha: string;
  tenantId: string;
  actorId: string;
  authorizedRole: string;
  gcpProjectId: string;
}

export type EntrySessionEnv = Record<string, string | undefined>;

function requireString(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new EntrySessionInputError(
      `${name} is required and must be non-empty.`,
    );
  }
  return trimmed;
}

export function validateEntrySessionInputs(
  env: EntrySessionEnv,
): EntrySessionConfig {
  const candidateSha = requireString(
    env.DRTS_CANDIDATE_SHA,
    "DRTS_CANDIDATE_SHA",
  );
  if (!FULL_SHA_PATTERN.test(candidateSha)) {
    throw new EntrySessionInputError(
      "DRTS_CANDIDATE_SHA must be a full 40-character lowercase hex commit SHA.",
    );
  }

  const allowed = requireString(
    env.DRTS_LIVE_ENTRY_ALLOWED_TARGETS,
    "DRTS_LIVE_ENTRY_ALLOWED_TARGETS",
  )
    .split(",")
    .map((entry) => entry.trim().replace(/\/$/, ""))
    .filter((entry) => entry.length > 0);
  const apiOrigin = requireString(
    env.DRTS_LIVE_ENTRY_API_ORIGIN,
    "DRTS_LIVE_ENTRY_API_ORIGIN",
  ).replace(/\/$/, "");

  let parsed: URL;
  try {
    parsed = new URL(apiOrigin);
  } catch {
    throw new EntrySessionInputError(
      "DRTS_LIVE_ENTRY_API_ORIGIN must be a valid HTTPS origin.",
    );
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== apiOrigin ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !allowed.includes(apiOrigin)
  ) {
    throw new EntrySessionInputError(
      "DRTS_LIVE_ENTRY_API_ORIGIN must be an HTTPS origin present in DRTS_LIVE_ENTRY_ALLOWED_TARGETS.",
    );
  }

  const gcpProjectId = requireString(
    env.DEV_GCP_PROJECT_ID,
    "DEV_GCP_PROJECT_ID",
  );
  if (gcpProjectId !== AUTHORIZED_DEV_GCP_PROJECT_ID) {
    throw new EntrySessionInputError(
      "DEV_GCP_PROJECT_ID is outside the authorized shared dev project.",
    );
  }

  const tenantId = requireString(
    env.DRTS_LIVE_ENTRY_TEST_TENANT_ID,
    "DRTS_LIVE_ENTRY_TEST_TENANT_ID",
  );
  if (tenantId !== AUTHORIZED_TEST_TENANT_ID) {
    throw new EntrySessionInputError(
      "DRTS_LIVE_ENTRY_TEST_TENANT_ID is outside the authorized pre-registered test tenant.",
    );
  }

  const actorId = requireString(
    env.DRTS_LIVE_ENTRY_TENANT_ACTOR_ID,
    "DRTS_LIVE_ENTRY_TENANT_ACTOR_ID",
  );
  if (actorId !== AUTHORIZED_TENANT_ACTOR_ID) {
    throw new EntrySessionInputError(
      "DRTS_LIVE_ENTRY_TENANT_ACTOR_ID is outside the authorized pre-registered tenant_admin grant.",
    );
  }

  const authorizedRole = requireString(
    env.DRTS_LIVE_ENTRY_AUTHORIZED_ROLE,
    "DRTS_LIVE_ENTRY_AUTHORIZED_ROLE",
  );
  if (authorizedRole !== AUTHORIZED_ENTRY_ROLE) {
    throw new EntrySessionInputError(
      `DRTS_LIVE_ENTRY_AUTHORIZED_ROLE must be "${AUTHORIZED_ENTRY_ROLE}" for the existing pre-registered WIF grant.`,
    );
  }

  return {
    apiOrigin,
    candidateSha,
    tenantId,
    actorId,
    authorizedRole,
    gcpProjectId,
  };
}

export function validateWifServiceAccount(serviceAccount: string): string {
  const trimmed = serviceAccount.trim();
  if (!trimmed) {
    throw new EntrySessionInputError(
      "WIF service account is required and must be non-empty.",
    );
  }
  const lowered = trimmed.toLowerCase();
  if (
    FORBIDDEN_MAP_SERVICE_ACCOUNT_PREFIXES.some((prefix) =>
      lowered.startsWith(prefix),
    )
  ) {
    throw new EntrySessionInputError(
      "WIF service account must not borrow the live-map observer or provisioning identity.",
    );
  }
  if (!PROJECT_SERVICE_ACCOUNT_PATTERN.test(lowered)) {
    throw new EntrySessionInputError(
      "WIF service account is outside the authorized shared dev project.",
    );
  }
  return trimmed;
}

/**
 * Ensures strictly increasing `iat` across retries so GoogleWorkloadIdentityAdapter's
 * one-time replay guard never rejects consecutive mints inside the same second.
 */
export class EntryFreshAssertionSource {
  private lastIat = -1;

  constructor(
    private readonly mint: () => Promise<string>,
    private readonly audience: string,
    private readonly wait: (ms: number) => Promise<void> = (ms) =>
      new Promise<void>((resolveWait) => setTimeout(resolveWait, ms)),
  ) {}

  async next(): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (this.lastIat >= 0 || attempt > 0) await this.wait(1_100);
      const token = await this.mint();
      let claims: { iat?: number; aud?: string };
      try {
        const segment = token.split(".")[1];
        if (!segment) throw new Error("Missing JWT payload");
        claims = JSON.parse(
          Buffer.from(segment, "base64url").toString("utf-8"),
        ) as { iat?: number; aud?: string };
      } catch {
        throw new Error("Malformed Google assertion; contents withheld.");
      }
      if (!Number.isSafeInteger(claims.iat) || claims.aud !== this.audience) {
        throw new Error("Invalid assertion audience or issuance time.");
      }
      if (claims.iat! <= this.lastIat) continue;
      this.lastIat = claims.iat!;
      return token;
    }
    throw new Error("Google did not issue an assertion with a distinct iat.");
  }
}

export function createGoogleAssertionSource(
  audience: string,
  serviceAccount: string,
  federatedToken: string,
  mask: (value: string) => void,
  fetchImpl: typeof fetch = fetch,
  wait?: (ms: number) => Promise<void>,
): EntryFreshAssertionSource {
  const validatedAccount = validateWifServiceAccount(serviceAccount);
  if (!federatedToken || /\s/.test(federatedToken)) {
    throw new EntrySessionInputError(
      "WIF federated token is missing or malformed.",
    );
  }
  mask(federatedToken);

  return new EntryFreshAssertionSource(
    async () => {
      const response = await fetchImpl(
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(validatedAccount)}:generateIdToken`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${federatedToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ audience, includeEmail: true }),
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        throw new Error(
          `Google assertion mint returned HTTP ${response.status}.`,
        );
      }
      const data = (await response.json()) as { token?: string };
      if (!data.token || /\s/.test(data.token)) {
        throw new Error("Google assertion absent from IAM response.");
      }
      mask(data.token);
      return data.token;
    },
    audience,
    wait,
  );
}

export interface ConflictingWorkflowCheckOptions {
  repository: string;
  ghToken: string;
  fetchImpl?: typeof fetch;
  mask?: (value: string) => void;
}

/**
 * Refuses startup when deploy-dev or any workflow sharing the pre-registered
 * test tenant_admin identity is active or scheduled. Point-in-time read-only
 * check (not a distributed lock); operators must also avoid overlapping runs.
 */
export async function checkConflictingWorkflowsIdle(
  options: ConflictingWorkflowCheckOptions,
): Promise<void> {
  const repository = options.repository.trim();
  if (!REPOSITORY_PATTERN.test(repository)) {
    throw new EntrySessionInputError(
      "GITHUB_REPOSITORY is missing or malformed.",
    );
  }
  const ghToken = options.ghToken.trim();
  if (!ghToken || /\s/.test(ghToken)) {
    throw new EntrySessionInputError(
      "GH_TOKEN is required to verify no conflicting workflow is active.",
    );
  }
  options.mask?.(ghToken);

  const fetcher = options.fetchImpl ?? fetch;
  for (const workflow of CONFLICTING_WORKFLOWS) {
    for (const status of ACTIVE_WORKFLOW_RUN_STATUSES) {
      const endpoint = `https://api.github.com/repos/${repository}/actions/workflows/${workflow}/runs?status=${status}&per_page=100`;
      const response = await fetcher(endpoint, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${ghToken}`,
          "x-github-api-version": "2022-11-28",
        },
      });
      if (!response.ok) {
        throw new Error(
          `Workflow overlap check returned HTTP ${response.status} for ${workflow}.`,
        );
      }
      const payload = (await response.json()) as { workflow_runs?: unknown };
      if (!Array.isArray(payload.workflow_runs)) {
        throw new Error(`Invalid workflow run listing for ${workflow}.`);
      }
      if (payload.workflow_runs.length > 0) {
        throw new EntrySessionOverlapError(
          `Conflicting workflow "${workflow}" has active/scheduled run(s) (${status}); refusing entry session issuance.`,
        );
      }
    }
  }
}

export async function verifyDeployedCandidateHealth(
  apiOrigin: string,
  candidateSha: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchImpl(`${apiOrigin}/health`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
  });
  const deployedSha = response.headers.get("x-drts-candidate-sha");
  if (!response.ok || deployedSha !== candidateSha) {
    throw new Error(
      `Deployed candidate health preflight failed (status=${response.status}, sha_match=${String(deployedSha === candidateSha)}).`,
    );
  }
}

export interface EntrySessionMintDeps {
  fetch: typeof fetch;
  readGoogleIdToken: () => string;
  mask: (value: string) => void;
  onSessionIssued?: (token: string) => void;
  onStage?: (stage: EntrySessionStage) => void;
  abortSignal?: AbortSignal | undefined;
}

async function apiRequest(
  config: EntrySessionConfig,
  fetchImpl: typeof fetch,
  path: string,
  init: RequestInit,
  options?: {
    abortSignal?: AbortSignal | undefined;
    onOkPayload?: (payload: {
      data?: Record<string, unknown>;
      token?: string;
    }) => void;
  },
): Promise<{
  data?: Record<string, unknown>;
  token?: string;
}> {
  const response = await fetchImpl(`${config.apiOrigin}/api/${path}`, {
    ...init,
    redirect: "error",
    signal: combineRequestSignal(options?.abortSignal, DEFAULT_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    if (path === "auth/token" && response.status === 409) {
      const body = (await response.json().catch(() => null)) as {
        error?: { code?: string };
      } | null;
      if (body?.error?.code === "WORKLOAD_ASSERTION_REPLAYED") {
        throw new EntryAssertionReplayError();
      }
    }
    throw new Error(
      `${path} returned HTTP ${response.status} (credential details omitted).`,
    );
  }
  const payload = (await response.json().catch(() => null)) as {
    data?: Record<string, unknown>;
    token?: string;
  } | null;
  if (payload !== null) {
    options?.onOkPayload?.(payload);
  }
  const deployedSha = response.headers.get("x-drts-candidate-sha");
  if (deployedSha !== config.candidateSha) {
    throw new Error("Deployed candidate SHA header mismatch.");
  }
  if (payload === null) {
    throw new Error(
      `${path} returned invalid JSON (credential details omitted).`,
    );
  }
  return payload;
}

export async function mintEntryTenantAdminSession(
  config: EntrySessionConfig,
  deps: EntrySessionMintDeps,
): Promise<string> {
  deps.onStage?.("assertion-validation");
  const idToken = deps.readGoogleIdToken().trim();
  if (!idToken || /[\r\n]/.test(idToken)) {
    throw new Error(
      "Google identity token for session minting is missing or malformed.",
    );
  }
  deps.mask(idToken);

  throwIfAborted(deps.abortSignal);
  deps.onStage?.("token-exchange");
  let tokenRegistered = false;
  // Intentionally omit deps.abortSignal on auth/token so an in-flight mint
  // still registers its issued token for immediate revocation in finally.
  const issued = await apiRequest(
    config,
    deps.fetch,
    "auth/token",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-drts-google-id-token": idToken,
        "x-actor-type": AUTHORIZED_ENTRY_ROLE,
        "x-actor-id": config.actorId,
        "x-realm": "tenant",
        "x-tenant-id": config.tenantId,
      },
      body: "{}",
    },
    {
      onOkPayload: (payload) => {
        // Mask and register revocation BEFORE apiRequest rejects on SHA
        // header mismatch or absence so a minted 8h token is never leaked.
        if (
          typeof payload.token === "string" &&
          payload.token.length > 0 &&
          !/\s/.test(payload.token)
        ) {
          deps.mask(payload.token);
          deps.onSessionIssued?.(payload.token);
          tokenRegistered = true;
        }
      },
    },
  );

  deps.onStage?.("token-validation");
  const sessionToken = issued.token;
  if (
    typeof sessionToken !== "string" ||
    !sessionToken ||
    /\s/.test(sessionToken)
  ) {
    throw new Error("auth/token did not return a usable session token.");
  }
  if (!tokenRegistered) {
    deps.mask(sessionToken);
    // Register the revocation handle BEFORE verifying auth/session so partial
    // bootstrap failures still revoke the minted session in finally.
    deps.onSessionIssued?.(sessionToken);
  }

  throwIfAborted(deps.abortSignal);
  deps.onStage?.("session-request");
  const session = await apiRequest(
    config,
    deps.fetch,
    "auth/session",
    {
      method: "GET",
      headers: { authorization: `Bearer ${sessionToken}` },
    },
    { abortSignal: deps.abortSignal },
  );

  deps.onStage?.("session-validation");
  const identity = session.data?.identity as
    | {
        realm?: string;
        actor_type?: string;
        actor_id?: string;
        tenant_id?: string;
        roles?: string[];
      }
    | undefined;
  if (
    session.data?.active !== true ||
    identity?.realm !== "tenant" ||
    identity?.actor_type !== AUTHORIZED_ENTRY_ROLE ||
    identity?.actor_id !== config.actorId ||
    identity?.tenant_id !== config.tenantId ||
    !Array.isArray(identity.roles) ||
    !identity.roles.includes(AUTHORIZED_ENTRY_ROLE)
  ) {
    throw new Error(
      "Minted tenant_admin session failed live verification via auth/session.",
    );
  }

  return sessionToken;
}

/**
 * Revokes an issued session token. Does not check x-drts-candidate-sha because
 * cleanup is still required even if the deployment rolled during the run.
 */
export async function revokeEntrySessionToken(
  apiOrigin: string,
  sessionToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchImpl(`${apiOrigin}/api/auth/logout`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${sessionToken}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  if (!response.ok) {
    throw new EntrySessionRevocationError(
      `Session revocation returned HTTP ${response.status}.`,
    );
  }
  const body = (await response.json().catch(() => null)) as {
    data?: { revoked?: boolean; logged_out?: boolean };
  } | null;
  if (body?.data?.revoked !== true || body.data.logged_out !== true) {
    throw new EntrySessionRevocationError(
      "Session revocation did not confirm revoked=true and logged_out=true.",
    );
  }
}

export interface EntrySessionLifecycleDeps {
  fetch: typeof fetch;
  mask: (value: string) => void;
  assertions: (config: EntrySessionConfig) => { next(): Promise<string> };
  checkOverlap: () => Promise<void>;
}

export interface EntrySessionOutcome<T> {
  value: T | undefined;
  sessionIssued: boolean;
  revocationConfirmed: boolean;
  timedOut: boolean;
  cancelled: boolean;
  workError: Error | null;
  revocationError: Error | null;
  trackedSecrets: string[];
}

export interface EntrySessionOptions {
  workTimeoutMs?: number;
  abortSignal?: AbortSignal | undefined;
}

/**
 * Runs `work(sessionToken, signal)` inside a strictly in-process short-lived
 * session lifecycle:
 *   overlap guard -> candidate health check -> mint (<=3 replay retries)
 *   -> work (bounded by workTimeoutMs and abortSignal) -> guaranteed revoke in finally.
 *
 * Never writes any token to GITHUB_ENV or GITHUB_OUTPUT, and never swallows
 * revocation failures.
 */
export async function withEntryRoleSession<T>(
  config: EntrySessionConfig,
  deps: EntrySessionLifecycleDeps,
  work: (sessionToken: string, signal: AbortSignal) => Promise<T>,
  options: EntrySessionOptions = {},
): Promise<EntrySessionOutcome<T>> {
  const workTimeoutMs = options.workTimeoutMs ?? DEFAULT_WORK_TIMEOUT_MS;
  const abortSignal = options.abortSignal;
  const trackedSecrets: string[] = [];
  const maskAndTrack = (value: string) => {
    if (value.length > 0 && !trackedSecrets.includes(value)) {
      trackedSecrets.push(value);
    }
    deps.mask(value);
  };

  let stage: EntrySessionStage = "overlap-guard";
  let issuedToken: string | null = null;
  let value: T | undefined;
  let timedOut = false;
  let cancelled = false;
  let workError: Error | null = null;
  let revocationConfirmed = false;
  let revocationError: Error | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    throwIfAborted(abortSignal);
    await deps.checkOverlap();
    throwIfAborted(abortSignal);
    stage = "candidate-preflight";
    await verifyDeployedCandidateHealth(
      config.apiOrigin,
      config.candidateSha,
      deps.fetch,
    );

    throwIfAborted(abortSignal);
    stage = "assertion-configuration";
    const assertions = deps.assertions(config);
    let verifiedToken: string | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      throwIfAborted(abortSignal);
      stage = "assertion-mint";
      const assertion = await assertions.next();
      maskAndTrack(assertion);
      throwIfAborted(abortSignal);
      try {
        verifiedToken = await mintEntryTenantAdminSession(config, {
          fetch: deps.fetch,
          mask: maskAndTrack,
          abortSignal,
          onStage: (nextStage) => {
            stage = nextStage;
          },
          readGoogleIdToken: () => assertion,
          onSessionIssued: (token) => {
            issuedToken = token;
          },
        });
        break;
      } catch (error) {
        if (!(error instanceof EntryAssertionReplayError)) {
          throw error;
        }
      }
    }
    if (!verifiedToken) {
      throw new Error("Assertion replay retries exhausted.");
    }

    throwIfAborted(abortSignal);
    stage = "work";
    const controller = new AbortController();
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new EntrySessionTimeoutError(
          `Entry role-boundary check timed out after ${workTimeoutMs}ms.`,
        );
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, workTimeoutMs);
    });

    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (!abortSignal) return;
      onAbort = () => {
        cancelled = true;
        const cancelErr =
          abortSignal.reason instanceof EntrySessionCancelledError
            ? abortSignal.reason
            : new EntrySessionCancelledError(
                "Entry session interrupted by termination signal",
              );
        controller.abort(cancelErr);
        reject(cancelErr);
      };
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    });

    const workPromise = work(verifiedToken, controller.signal);
    workPromise.catch(() => undefined);

    try {
      value = await Promise.race([workPromise, timeoutPromise, abortPromise]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (abortSignal && onAbort) {
        abortSignal.removeEventListener("abort", onAbort);
      }
    }
  } catch (error) {
    if (error instanceof EntrySessionCancelledError) {
      cancelled = true;
      workError = error;
    } else if (error instanceof EntrySessionTimeoutError) {
      timedOut = true;
      workError = error;
    } else if (stage === "work" && isAbortTimeoutError(error)) {
      timedOut = true;
      workError = new EntrySessionTimeoutError(
        "Entry role-boundary HTTP request timed out.",
      );
    } else if (error instanceof EntrySessionOverlapError) {
      workError = error;
    } else {
      workError = new EntrySessionError(stage, error);
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (issuedToken !== null) {
      try {
        await revokeEntrySessionToken(
          config.apiOrigin,
          issuedToken,
          deps.fetch,
        );
        revocationConfirmed = true;
      } catch (error) {
        revocationConfirmed = false;
        revocationError = new EntrySessionError("revocation", error);
      }
    }
  }

  return {
    value,
    sessionIssued: issuedToken !== null,
    revocationConfirmed,
    timedOut,
    cancelled,
    workError,
    revocationError,
    trackedSecrets,
  };
}

export async function preflightEntrySession(
  env: EntrySessionEnv,
  deps: {
    fetch?: typeof fetch;
    mask?: (value: string) => void;
    checkOverlap?: () => Promise<void>;
  } = {},
): Promise<void> {
  const fetcher = deps.fetch ?? fetch;
  const mask = deps.mask ?? (() => undefined);
  let stage: EntrySessionStage = "input-validation";
  try {
    const config = validateEntrySessionInputs(env);
    if (env.GITHUB_ACTIONS !== "true") {
      throw new EntrySessionInputError(
        "Hosted runner (GITHUB_ACTIONS=true) is required for entry session issuance.",
      );
    }
    stage = "overlap-guard";
    if (deps.checkOverlap) {
      await deps.checkOverlap();
    } else {
      await checkConflictingWorkflowsIdle({
        repository: env.GITHUB_REPOSITORY ?? "",
        ghToken: env.GH_TOKEN ?? "",
        fetchImpl: fetcher,
        mask,
      });
    }
    stage = "candidate-preflight";
    await verifyDeployedCandidateHealth(
      config.apiOrigin,
      config.candidateSha,
      fetcher,
    );
  } catch (error) {
    throw new EntrySessionError(stage, error);
  }
}

async function main(): Promise<void> {
  const mask = (value: string) => {
    console.log(
      `::add-mask::${value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`,
    );
  };
  if (process.argv.includes("--preflight")) {
    await preflightEntrySession(process.env, { fetch, mask });
    console.log(
      "Entry session preflight: inputs, workflow overlap guard, and deployed SHA verified.",
    );
    return;
  }
  throw new EntrySessionInputError(
    "entry-session.ts only supports --preflight as a standalone CLI; sessions stay strictly in-process inside entry-acceptance-runner.ts.",
  );
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(
      error instanceof EntrySessionError
        ? error.message
        : "Entry session preflight failed; credential details omitted.",
    );
    process.exitCode = 1;
  });
}
