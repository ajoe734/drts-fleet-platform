import { createHash, createPublicKey } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
function isLoopbackHttpOrigin(audience: string): boolean {
  try {
    const parsed = new URL(audience);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

export async function getGoogleIdToken(
  audience: string,
): Promise<string | null> {
  // Use injected ID tokens minted by the GitHub action directly
  if (
    audience === process.env.SR_LIVE_DOC_LIVE_TARGET_ORIGIN &&
    process.env.SR_LIVE_DOC_ID_TOKEN_TARGET
  ) {
    return process.env.SR_LIVE_DOC_ID_TOKEN_TARGET;
  }
  if (
    audience === process.env.SR_LIVE_DOC_LIVE_API_ORIGIN &&
    process.env.SR_LIVE_DOC_ID_TOKEN_API
  ) {
    return process.env.SR_LIVE_DOC_ID_TOKEN_API;
  }
  if (
    audience === process.env.SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN &&
    process.env.SR_LIVE_DOC_ID_TOKEN_TENANT
  ) {
    return process.env.SR_LIVE_DOC_ID_TOKEN_TENANT;
  }
  if (
    audience === process.env.SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN &&
    process.env.SR_LIVE_DOC_ID_TOKEN_PLATFORM
  ) {
    return process.env.SR_LIVE_DOC_ID_TOKEN_PLATFORM;
  }

  // Fallback to error if running under WIF in the action but token wasn't injected
  if (
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    process.env.GOOGLE_GHA_CREDS_PATH
  ) {
    throw new Error(
      `Missing injected WIF ID token for audience ${audience}. The workflow must mint it via auth@v2 and pass it via environment variables.`,
    );
  }

  // Explicit opt-in for local VM loopback acceptance only (never set in CI/live).
  if (
    process.env.SR_LIVE_DOC_ALLOW_LOCAL_LOOPBACK_NO_WIF === "true" &&
    isLoopbackHttpOrigin(audience)
  ) {
    return null;
  }

  throw new Error(`Missing injected WIF ID token for audience ${audience}.`);
}

/**
 * Shared logic behind SR-LIVE-DOC-RUNNER-001's authenticated artifact
 * downloader. Kept dependency-free (no vitest, no Nest, no Next) so it can be
 * exercised by both the acceptance harness
 * (`live-document-acceptance.test.ts`, which drives it over a real loopback
 * HTTP boundary) and plain unit tests
 * (`tests/unit/system-remediation/sr-live-doc-001/`).
 */

export type FetchLike = typeof fetch;

// Allowlist only public v1 fields. A server-supplied key, download HMAC or
// statement data hash must not become input to independent PDF verification.
function readPdfManifest(headers: Headers) {
  return {
    version: headers.get("x-drts-pdf-signature-version"),
    status: headers.get("x-drts-pdf-signature-status"),
    algorithm: headers.get("x-drts-pdf-signature-algorithm"),
    keyId: headers.get("x-drts-pdf-signature-key-id"),
    sha256: headers.get("x-drts-artifact-sha256"),
    signature: headers.get("x-drts-pdf-signature"),
  };
}

export interface DownloadOutcome {
  errorData?: any;
  status: number;
  bytes: Buffer | null;
  contentType: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  candidateSha: string | null;
  pdfManifest: ReturnType<typeof readPdfManifest> | null;
}

// Only the configured live statement has this contract. The loopback harness
// has no deployed SHA, and other document tracks check their own responses.
function requireLiveStatementCandidate(url: string, received: string | null) {
  const origin = process.env.SR_LIVE_DOC_LIVE_TARGET_ORIGIN;
  const path = process.env.SR_LIVE_DOC_LIVE_STATEMENT_PATH;
  if (!origin || !path) return;
  const endpoint = origin + path;
  if (url !== endpoint && !url.startsWith(`${endpoint}?`)) return;

  const expected = process.env.CANDIDATE_SHA;
  if (!expected?.trim()) throw new Error("Missing CANDIDATE_SHA");
  if (!/^[a-f0-9]{40}$/.test(expected))
    throw new Error("Invalid CANDIDATE_SHA");
  if (!received?.trim())
    throw new Error("Missing x-drts-candidate-sha on bank statement");
  if (received !== expected)
    throw new Error("Mismatch x-drts-candidate-sha on bank statement");
}

/**
 * Downloads bytes over a real HTTP round trip. Never treats a non-2xx
 * response as bytes -- the failure's `errorCode` (when the body is the
 * platform's JSON error envelope) is reported instead, so a caller can tell
 * "rejected as expected" apart from "silently got zero bytes".
 */
export async function downloadArtifact(
  url: string,
  init: RequestInit = {},
  fetchImpl: FetchLike = fetch,
): Promise<DownloadOutcome> {
  const res = await fetchImpl(url, init);
  const contentType = res.headers.get("content-type");
  const candidateSha = res.headers.get("x-drts-candidate-sha");
  if (res.status >= 200 && res.status < 300) {
    requireLiveStatementCandidate(url, candidateSha);
    const bytes = Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      bytes,
      contentType,
      pdfManifest:
        contentType?.split(";")[0]?.trim().toLowerCase() === "application/pdf"
          ? readPdfManifest(res.headers)
          : null,
      errorCode: null,
      errorMessage: null,
      candidateSha,
      errorData: null,
    };
  }
  let errorCode: string | null = null;
  let errorMessage: string | null = null;
  let errorData: any = null;
  try {
    const body = (await res.json()) as any;
    errorCode = body?.error?.code ?? null;
    errorMessage = body?.error?.message ?? null;
    errorData =
      body?.error?.details ?? body?.error?.data ?? body?.error ?? null;
  } catch {
    errorCode = null;
  }
  return {
    status: res.status,
    bytes: null,
    contentType,
    pdfManifest: null,
    errorCode,
    errorMessage,
    candidateSha,
    errorData,
  };
}

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export type BankSignatureStatus =
  | "SIGNED"
  | "UNSIGNED"
  | "TAMPERED"
  | "UNKNOWN";

export interface IndependentVerifierOutcome {
  exitCode: number;
  ok: boolean;
  hashMatch: boolean | null;
  /** No signature result for an unreadable manifest or explicit UNSIGNED. */
  signatureVerified: boolean | null;
  signatureStatus: BankSignatureStatus;
  diagnostic?: "INVALID_PDF_MANIFEST" | "INVALID_TEXT_MANIFEST";
  /** SHA-256 of the supplied key in DER form; null when absent or unreadable. */
  publicKeyFingerprint: string | null;
  /** Key ID of the PDF response; null when absent or not a plain identifier. */
  responseKeyId: string | null;
  stdout: string;
  stderr: string;
}

export interface RunIndependentBankVerifierOptions {
  /** Path to the independent `verify_artifact.py` (SR-BANK-003). */
  verifierScriptPath: string;
  artifactBytes: Buffer;
  pdfManifest?: DownloadOutcome["pdfManifest"];
  publicKeyPem?: string | null;
  pythonBin?: string;
}

function fingerprintPublicKey(pem: string | null | undefined): string | null {
  if (!pem) return null;
  try {
    return sha256Hex(
      createPublicKey(pem).export({ type: "spki", format: "der" }),
    );
  } catch {
    return null;
  }
}

/**
 * Runs SR-BANK-003. Without a verified signature it also logs which key was
 * supplied, which key the response names and whether the content matches its
 * own hash, so that a wrong key can be told from altered content.
 */
export function runIndependentBankVerifier(
  options: RunIndependentBankVerifierOptions,
): IndependentVerifierOutcome {
  const keyId = options.pdfManifest?.keyId ?? "";
  const outcome: IndependentVerifierOutcome = {
    ...invokeBankVerifier(options),
    publicKeyFingerprint: fingerprintPublicKey(options.publicKeyPem),
    responseKeyId: /^[A-Za-z0-9._:/@-]{1,200}$/.test(keyId) ? keyId : null,
  };
  if (!liveSigningGatePassed(outcome)) {
    const contentMatches = outcome.stdout.includes("SHA-256 Match:    FAILED")
      ? "no"
      : outcome.hashMatch
        ? "yes"
        : "not checked";
    console.error(
      `SR-BANK-003: signature not verified. Supplied public key SHA-256: ${outcome.publicKeyFingerprint ?? "none or unreadable"}. Response key ID: ${outcome.responseKeyId ?? "none or invalid"}. Content matches its SHA-256: ${contentMatches}.`,
    );
  }
  return outcome;
}

/**
 * Pass the original bytes to SR-BANK-003. PDF metadata travels separately
 * from the file and from the externally authorized public key.
 */
function invokeBankVerifier(
  options: RunIndependentBankVerifierOptions,
): Omit<IndependentVerifierOutcome, "publicKeyFingerprint" | "responseKeyId"> {
  const {
    verifierScriptPath,
    artifactBytes,
    pdfManifest,
    publicKeyPem,
    pythonBin = "python3",
  } = options;

  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "bank-verifier-"));
    const artifactPath = join(
      dir,
      pdfManifest ? "artifact.pdf" : "artifact.txt",
    );
    writeFileSync(artifactPath, artifactBytes);

    const args = [verifierScriptPath, artifactPath];
    if (pdfManifest) {
      const manifestPath = join(dir, "pdf-manifest.json");
      writeFileSync(manifestPath, JSON.stringify(pdfManifest));
      args.push("--pdf-manifest", manifestPath);
    }
    if (publicKeyPem) {
      const pubkeyPath = join(dir, "trusted.pem");
      writeFileSync(pubkeyPath, publicKeyPem);
      args.push("--public-key", pubkeyPath);
    }

    const result = spawnSync(pythonBin, args, {
      encoding: "utf-8",
      env: { PATH: process.env.PATH },
      timeout: 10000,
    });
    const stdout = result.stdout || "";
    const stderr = result.stderr || "";

    if (result.error) {
      return {
        exitCode: 1,
        ok: false,
        hashMatch: false,
        signatureVerified: false,
        signatureStatus: "UNKNOWN",
        stdout: "",
        stderr: result.error.message,
      };
    }

    const exitCode = result.status ?? 1;
    const ok = exitCode === 0;

    // Parsing failed before either cryptographic check. Keep the original
    // process result and never report a digest mismatch for an unparsed PDF.
    if (
      !ok &&
      !stdout &&
      (stderr.includes("INVALID_PDF_MANIFEST:") ||
        stderr.includes("UnicodeDecodeError:") ||
        stderr.includes("ValueError: Missing manifest delimiter in artifact"))
    ) {
      const diagnostic = stderr.includes("INVALID_PDF_MANIFEST:")
        ? "INVALID_PDF_MANIFEST"
        : "INVALID_TEXT_MANIFEST";
      console.error(
        `SR-BANK-003: ${diagnostic}. No independent signature verified.`,
      );
      return {
        exitCode,
        ok,
        hashMatch: null,
        signatureVerified: null,
        signatureStatus: "UNKNOWN",
        diagnostic,
        stdout,
        stderr,
      };
    }

    const lines = stdout.split(/\r?\n/);
    const hashMatch = lines.includes("[*] SHA-256 Match:    PASSED");

    let signatureStatus: BankSignatureStatus = "UNKNOWN";
    if (lines.includes("[*] Signature Status: SIGNED"))
      signatureStatus = "SIGNED";
    else if (lines.includes("[*] Signature Status: UNSIGNED"))
      signatureStatus = "UNSIGNED";

    let signatureVerified: boolean | null = null;
    if (signatureStatus === "SIGNED") {
      signatureVerified = lines.includes(
        "[+] OpenSSL Cryptographic Signature Verification: PASSED (Verified OK)",
      );
    } else if (
      signatureStatus === "UNSIGNED" &&
      stdout.includes("Defect detected")
    ) {
      signatureVerified = false;
    }

    if (
      lines.includes("[*] SHA-256 Match:    FAILED (TAMPERED)") ||
      lines.includes("[!] OpenSSL Signature Verification: FAILED")
    ) {
      signatureStatus = "TAMPERED";
      signatureVerified = false;
    }

    return {
      exitCode,
      ok,
      hashMatch,
      signatureVerified,
      signatureStatus,
      stdout,
      stderr,
    };
  } catch (error: any) {
    return {
      exitCode: 1,
      ok: false,
      hashMatch: false,
      signatureVerified: false,
      signatureStatus: "UNKNOWN",
      stdout: "",
      stderr: error.message,
    };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The live signing gate this task's acceptance requires: an explicit
 * UNSIGNED artifact is a valid, useful state (SR-BANK-003's default), but it
 * is not live signing success. Only a hash-matched, SIGNED, OpenSSL-verified
 * artifact clears the gate.
 */
export function liveSigningGatePassed(
  outcome: IndependentVerifierOutcome,
): boolean {
  return (
    outcome.ok &&
    outcome.hashMatch === true &&
    outcome.signatureStatus === "SIGNED" &&
    outcome.signatureVerified === true
  );
}

export interface RuntimeShaBinding {
  /** The immutable candidate whose behaviour is under test. */
  runtimeSha: string;
  /** The commit that supplied this run's workflow/test definition. */
  workflowSha: string;
}

/**
 * Mirrors the CANDIDATE_SHA / WORKFLOW_SHA split already established by
 * `.github/workflows/tenant-binding-acceptance.yml`: a push-triggered run's
 * evidence must never conflate "which commit changed the workflow" with
 * "which commit is being accepted".
 */
export function resolveRuntimeShaBinding(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeShaBinding {
  return {
    runtimeSha: env.CANDIDATE_SHA || env.GITHUB_SHA || "unknown",
    workflowSha: env.WORKFLOW_SHA || env.GITHUB_SHA || "unknown",
  };
}

/**
 * Mirrors `snakeToCamelCase` / `deepToCamelCase` in `packages/api-client/src/index.ts`.
 * `apps/api`'s global `SnakeCaseInterceptor` converts JSON wire keys to snake_case
 * while report renderers (CSV/PDF/XLSX) emit the canonical camelCase field names.
 * Decoding keys (without touching values or key insertion order) restores the
 * internal record shape before full header/order/row-count/value verification.
 */
export function snakeToCamelCase(key: string): string {
  return key.replace(/_([a-z])/g, (_match, letter: string) =>
    letter.toUpperCase(),
  );
}

export function deepToCamelCase(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => deepToCamelCase(item));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        snakeToCamelCase(k),
        deepToCamelCase(v),
      ]),
    );
  }
  return value;
}

export const LIVE_CASE_TIMEOUT_MS = 90_000;

function decodeReportWireValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => decodeReportWireValue(item));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => {
        const camelKey = snakeToCamelCase(k);
        if (
          camelKey === "complaintsByCategory" &&
          v !== null &&
          typeof v === "object" &&
          !Array.isArray(v)
        ) {
          return [camelKey, { ...(v as Record<string, unknown>) }];
        }
        return [camelKey, decodeReportWireValue(v)];
      }),
    );
  }
  return value;
}

export function decodeReportJobDetailWire(
  rawJobDetail: unknown,
): Record<string, unknown> {
  if (
    !rawJobDetail ||
    typeof rawJobDetail !== "object" ||
    Array.isArray(rawJobDetail)
  ) {
    throw new Error("Invalid report job detail payload");
  }
  return decodeReportWireValue(rawJobDetail) as Record<string, unknown>;
}

export interface DecodedReportFetchOptions {
  requireNonEmpty?: boolean;
}

export function createDecodedReportFetch(
  fetchImpl: FetchLike = fetch,
  options: DecodedReportFetchOptions = {},
): FetchLike {
  const requireNonEmpty = options.requireNonEmpty !== false;
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (
      response.status === 200 &&
      !urlStr.includes("/artifact") &&
      response.headers
        .get("content-type")
        ?.toLowerCase()
        .includes("application/json")
    ) {
      const payload = (await response.json()) as Record<string, unknown> | null;
      if (
        payload &&
        typeof payload === "object" &&
        payload.data &&
        typeof payload.data === "object"
      ) {
        const decoded = decodeReportJobDetailWire(payload.data);
        if (
          requireNonEmpty &&
          (!Array.isArray(decoded.rows) || decoded.rows.length === 0)
        ) {
          throw new Error(
            "Report job detail contains empty rows (rows.length === 0); empty report cannot pass live acceptance.",
          );
        }
        payload.data = decoded;
      }
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(JSON.stringify(payload), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    if (
      response.status === 200 &&
      urlStr.includes("/artifact") &&
      requireNonEmpty
    ) {
      const rawBytes = await response.arrayBuffer();
      if (rawBytes.byteLength === 0) {
        throw new Error(
          "Report artifact download returned 0 bytes; empty artifact cannot pass live acceptance.",
        );
      }
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(rawBytes, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    return response;
  };
}

/**
 * The only Tenant identity this workflow's service account may ask for. It is
 * the registered grant deploy-dev.yml uses in "Issue deployment-machine Tenant
 * acceptance session".
 */
export const TENANT_ACCEPTANCE_IDENTITY = Object.freeze({
  tenantId: "10000000-0000-0000-0000-000000000201",
  actorId: "10000000-0000-0000-0000-000000000901",
  role: "tenant_admin",
  scope: "tenant:billing:read",
});

export const TENANT_SESSION_ENV_KEY = "SR_LIVE_DOC_TENANT_SESSION_TOKEN";

/** The console cookie that carries a bank session. */
export const BANK_SESSION_COOKIE = "drts_bank_console_session";

/** The bank roles the live cases need, each with the input it arrives in. */
export const BANK_LOGIN_ROLES = Object.freeze({
  bank_finance: "SR_LIVE_DOC_LIVE_SESSION_COOKIE",
  bank_ops_viewer: "SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER",
});

// The bank sessions come from the source chosen at dispatch. The cross-tenant
// session has no issuing path here. The Tenant session above never stands in
// for one of them.
const SUPPLIED_SESSION_ENV_KEYS = [
  ...Object.values(BANK_LOGIN_ROLES),
  "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
];

const REQUIRED_LIVE_INPUT_ENV_KEYS = [
  "SR_LIVE_DOC_LIVE_API_ORIGIN",
  "SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN",
  "SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN",
  "SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH",
  "SR_LIVE_DOC_LIVE_PLACARD_PATH",
  "SR_LIVE_DOC_LIVE_REPORT_PATH",
];

/** Names, never values, of what a live run still needs. */
export function listMissingLiveInputs(env: NodeJS.ProcessEnv): string[] {
  return [
    ...[...SUPPLIED_SESSION_ENV_KEYS, TENANT_SESSION_ENV_KEY].filter(
      (key) => !env[key]?.includes("."),
    ),
    ...REQUIRED_LIVE_INPUT_ENV_KEYS.filter((key) => !env[key]),
  ];
}

// Both credentials go into headers, and the session also goes into a workflow
// command and GITHUB_OUTPUT, so neither may contain whitespace or a newline.
const CREDENTIAL_PATTERN = /^[A-Za-z0-9._~+/=-]+$/;

// Report the status and the error code only. The rest of a response body is
// untrusted here and may repeat a credential.
function describeResponse(status: number, body: any): string {
  const code = body?.error?.code;
  const safeCode =
    typeof code === "string" && /^[A-Z0-9_]{1,80}$/.test(code)
      ? ` (${code})`
      : "";
  return `HTTP ${status}${safeCode}`;
}

function requireOrigin(env: NodeJS.ProcessEnv, key: string): string {
  const origin = env[key] ?? "";
  if (!origin.startsWith("https://") && !isLoopbackHttpOrigin(origin))
    throw new Error(`${key} must be an https origin.`);
  return origin;
}

async function callAuthApi(
  apiOrigin: string,
  path: string,
  init: RequestInit,
  fetchImpl: FetchLike,
): Promise<{ status: number; ok: boolean; body: any; reason: string }> {
  const response = await fetchImpl(`${apiOrigin}${path}`, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => null)) as any;
  return {
    status: response.status,
    ok: response.ok,
    body,
    reason: describeResponse(response.status, body),
  };
}

/**
 * Exchanges one Google assertion for one Tenant session. The API accepts an
 * assertion once, so one that another step also holds is refused before use.
 */
export async function issueTenantSession(
  apiOrigin: string,
  assertion: string | undefined,
  otherAssertions: readonly (string | undefined)[],
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  if (!assertion || !CREDENTIAL_PATTERN.test(assertion))
    throw new Error("Tenant session exchange has no usable Google assertion.");
  if (otherAssertions.includes(assertion))
    throw new Error(
      "Tenant session exchange was given a Google assertion that another step also uses.",
    );

  const { tenantId, actorId, role } = TENANT_ACCEPTANCE_IDENTITY;
  const issued = await callAuthApi(
    apiOrigin,
    "/api/auth/token",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-drts-google-id-token": assertion,
        "x-actor-type": role,
        "x-actor-id": actorId,
        "x-realm": "tenant",
        "x-tenant-id": tenantId,
      },
      body: "{}",
    },
    fetchImpl,
  );
  if (!issued.ok)
    throw new Error(`Tenant session exchange was refused: ${issued.reason}.`);
  const token = issued.body?.token;
  if (typeof token !== "string" || !CREDENTIAL_PATTERN.test(token))
    throw new Error("Tenant session exchange returned no usable token.");
  return token;
}

/** Reads the session back and requires the registered identity and scope. */
export async function verifyTenantSession(
  apiOrigin: string,
  token: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const session = await callAuthApi(
    apiOrigin,
    "/api/auth/session",
    { headers: { authorization: `Bearer ${token}` } },
    fetchImpl,
  );
  if (!session.ok)
    throw new Error(`Tenant session could not be read: ${session.reason}.`);

  const expected = TENANT_ACCEPTANCE_IDENTITY;
  const identity = session.body?.data?.identity;
  const mismatches = Object.entries({
    active: session.body?.data?.active === true,
    realm: identity?.realm === "tenant",
    tenant_id: identity?.tenant_id === expected.tenantId,
    actor_id: identity?.actor_id === expected.actorId,
    [`role ${expected.role}`]:
      Array.isArray(identity?.roles) && identity.roles.includes(expected.role),
    [`scope ${expected.scope}`]:
      Array.isArray(identity?.scopes) &&
      identity.scopes.includes(expected.scope),
  })
    .filter(([, matches]) => !matches)
    .map(([name]) => name);
  if (mismatches.length > 0)
    throw new Error(
      `Tenant session does not match the registered identity: ${mismatches.join(", ")}.`,
    );
}

/** Logs the session out, then requires the API to refuse it. */
export async function revokeTenantSession(
  apiOrigin: string,
  token: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const authorization = `Bearer ${token}`;
  const logout = await callAuthApi(
    apiOrigin,
    "/api/auth/logout",
    {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: "{}",
    },
    fetchImpl,
  );
  if (!logout.ok || logout.body?.data?.revoked !== true)
    throw new Error(
      `Tenant session revocation was not confirmed: ${logout.reason}.`,
    );
  const readback = await callAuthApi(
    apiOrigin,
    "/api/auth/session",
    { headers: { authorization } },
    fetchImpl,
  );
  if (readback.status !== 401)
    throw new Error(
      `Tenant session was not refused after revocation: ${readback.reason}.`,
    );
}

/**
 * Workflow entry point. `issue` publishes the session as the step output
 * `token`; `revoke` ends it. Both record the result, without the token, in
 * SR_LIVE_DOC_TENANT_SESSION_EVIDENCE.
 */
export async function runTenantSessionCommand(
  command: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const evidencePath = env.SR_LIVE_DOC_TENANT_SESSION_EVIDENCE;
  const outputPath = env.GITHUB_OUTPUT;
  if (!evidencePath || !outputPath) {
    console.error(
      "SR_LIVE_DOC_TENANT_SESSION_EVIDENCE and GITHUB_OUTPUT are required.",
    );
    return 1;
  }
  const record: Record<string, unknown> = existsSync(evidencePath)
    ? JSON.parse(readFileSync(evidencePath, "utf-8"))
    : {
        ...resolveRuntimeShaBinding(env),
        ...TENANT_ACCEPTANCE_IDENTITY,
        issued: false,
        verified: false,
        revoked: false,
        errors: [],
      };
  let exitCode = 0;
  try {
    const apiOrigin = requireOrigin(env, "SR_LIVE_DOC_LIVE_API_ORIGIN");

    if (command === "issue") {
      const token = await issueTenantSession(
        apiOrigin,
        env.SR_LIVE_DOC_TENANT_SESSION_ASSERTION,
        [
          env.SR_LIVE_DOC_ID_TOKEN_TARGET,
          env.SR_LIVE_DOC_ID_TOKEN_API,
          env.SR_LIVE_DOC_ID_TOKEN_TENANT,
          env.SR_LIVE_DOC_ID_TOKEN_PLATFORM,
        ],
      );
      // Mask it before anything can print it, and publish it before checking
      // it, so the revoke step also ends a session that fails the check.
      console.log(`::add-mask::${token}`);
      appendFileSync(outputPath, `token=${token}\n`);
      record.issued = true;
      await verifyTenantSession(apiOrigin, token);
      record.verified = true;
    } else if (command === "revoke") {
      const token = env[TENANT_SESSION_ENV_KEY];
      if (!token) throw new Error(`${TENANT_SESSION_ENV_KEY} is required.`);
      await revokeTenantSession(apiOrigin, token);
      record.revoked = true;
    } else {
      throw new Error("Expected the command issue, revoke or bank-login.");
    }
    console.log(`Tenant session ${command}: done.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    (record.errors as string[]).push(message);
    console.error(`::error::${message}`);
    exitCode = 1;
  }
  mkdirSync(dirname(evidencePath), { recursive: true });
  writeFileSync(evidencePath, JSON.stringify(record, null, 2) + "\n");
  return exitCode;
}

/** The dispatch choices for the bank sessions, with what each one shows. */
export const BANK_LOGIN_SOURCES = Object.freeze({
  stored_cookie:
    "Cookies stored as secrets. This run did not check who issued them.",
  shared_dev_demo_login:
    "The shared dev demo login signs whichever bank and role the caller names, without checking an identity. It does not prove that the production sign-in issues the right role.",
});

/**
 * Signs in once through the deployed bank console's own login and returns the
 * cookie value as the console sent it, which may be URL-encoded.
 */
export async function requestBankDemoLogin(
  options: {
    targetOrigin: string;
    idToken: string | undefined;
    bankCode: string | undefined;
    candidateSha: string | undefined;
    role: string;
  },
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const { targetOrigin, idToken, bankCode, candidateSha, role } = options;
  if (!idToken || !CREDENTIAL_PATTERN.test(idToken))
    throw new Error("Bank demo login has no usable Google ID token.");
  // Without a bank the console would silently sign in to its default one.
  if (!bankCode || !/^[A-Za-z0-9_-]+$/.test(bankCode))
    throw new Error("Bank demo login needs live_bank_code.");

  const response = await fetchImpl(`${targetOrigin}/api/auth/login`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${idToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ bank: bankCode, role }),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Error(`Bank demo login for ${role} got no answer.`);
  });
  if (response.status !== 303) {
    const body = await response.json().catch(() => null);
    throw new Error(
      `Bank demo login for ${role} was refused: ${describeResponse(response.status, body)}.`,
    );
  }
  if (
    !candidateSha ||
    response.headers.get("x-drts-candidate-sha") !== candidateSha
  )
    throw new Error(
      `Bank demo login for ${role} was answered by another version than candidate_sha.`,
    );

  const cookie = response.headers
    .getSetCookie()
    .filter((entry) => entry.startsWith(`${BANK_SESSION_COOKIE}=`))
    .map((entry) => entry.slice(BANK_SESSION_COOKIE.length + 1).split(";")[0]!)
    .at(-1);
  if (!cookie)
    throw new Error(`Bank demo login for ${role} returned no session cookie.`);
  let session: RegExpMatchArray | null = null;
  try {
    session = decodeURIComponent(cookie).match(
      /^([a-z_]+):([A-Za-z0-9_-]+)\.[0-9a-f]{64}$/,
    );
  } catch {
    // Not URL-encoded text, so not a session either.
  }
  if (!session)
    throw new Error(`Bank demo login for ${role} returned no usable session.`);
  const mismatches = [
    ...(session[1] === role ? [] : ["role"]),
    ...(session[2] === bankCode ? [] : ["bank"]),
  ];
  if (mismatches.length > 0)
    throw new Error(
      `Bank demo login for ${role} returned a session for another ${mismatches.join(" and ")}.`,
    );
  return cookie;
}

/**
 * Workflow entry point `bank-login`. Records the source chosen at dispatch in
 * SR_LIVE_DOC_BANK_LOGIN_EVIDENCE. Only for the demo login does it also sign in
 * and publish one step output per role; both roles are published, or neither.
 */
export async function runBankLoginCommand(
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const evidencePath = env.SR_LIVE_DOC_BANK_LOGIN_EVIDENCE;
  const outputPath = env.GITHUB_OUTPUT;
  if (!evidencePath || !outputPath) {
    console.error(
      "SR_LIVE_DOC_BANK_LOGIN_EVIDENCE and GITHUB_OUTPUT are required.",
    );
    return 1;
  }
  const source = env.SR_LIVE_DOC_BANK_LOGIN_SOURCE ?? "";
  const bankCode = env.SR_LIVE_DOC_LIVE_BANK_CODE;
  const signedIn: string[] = [];
  const errors: string[] = [];
  try {
    if (!Object.hasOwn(BANK_LOGIN_SOURCES, source))
      throw new Error(
        `bank_login_source must be one of: ${Object.keys(BANK_LOGIN_SOURCES).join(", ")}.`,
      );
    if (source === "shared_dev_demo_login") {
      const targetOrigin = requireOrigin(env, "SR_LIVE_DOC_LIVE_TARGET_ORIGIN");
      const outputs: string[] = [];
      for (const role of Object.keys(BANK_LOGIN_ROLES)) {
        const cookie = await requestBankDemoLogin({
          targetOrigin,
          idToken: env.SR_LIVE_DOC_ID_TOKEN_TARGET,
          bankCode,
          candidateSha: env.CANDIDATE_SHA,
          role,
        });
        const decoded = decodeURIComponent(cookie);
        const signature = decoded.slice(decoded.lastIndexOf(".") + 1);
        // `%` starts an escape sequence in a workflow command.
        for (const value of new Set([cookie, decoded, signature]))
          console.log(`::add-mask::${value.replaceAll("%", "%25")}`);
        outputs.push(`${role}=${cookie}\n`);
        signedIn.push(role);
      }
      appendFileSync(outputPath, outputs.join(""));
    }
    console.log(`Bank login source ${source}: done.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    errors.push(message);
    console.error(`::error::${message}`);
  }
  mkdirSync(dirname(evidencePath), { recursive: true });
  writeFileSync(
    evidencePath,
    JSON.stringify(
      {
        ...resolveRuntimeShaBinding(env),
        source,
        limitation:
          BANK_LOGIN_SOURCES[source as keyof typeof BANK_LOGIN_SOURCES] ?? null,
        bankCode: bankCode || null,
        roles: Object.keys(BANK_LOGIN_ROLES),
        signedIn,
        errors,
      },
      null,
      2,
    ) + "\n",
  );
  return errors.length > 0 ? 1 : 0;
}

export const CROSS_TENANT_SESSION_ENV_KEY =
  "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT";
export const TENANT_CONSOLE_ORIGIN_ENV_KEY =
  "SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN";

export interface RejectedResponseOutcome {
  status: number;
  contentType: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  candidateSha: string | null;
}

export interface AssertRejectedResponseOptions {
  label: string;
  url: string;
  init?: RequestInit;
  expectedStatus: number;
  expectedErrorCode?: string | undefined;
  expectedCandidateSha?: string | undefined;
  requireCandidateSha?: boolean;
  fetchImpl?: FetchLike;
}

export interface VerifyPlacardAndReportRejectionsOptions {
  apiOrigin: string;
  tenantConsoleOrigin: string;
  reportPath: string;
  validPlacardDownloadUrl: string;
  placardDownloadHeaders?: HeadersInit;
  tenantSession: string | undefined;
  crossTenantSession: string | undefined;
  apiIdToken?: string | null;
  tenantIdToken?: string | null;
  candidateSha: string | undefined;
  fetchImpl?: FetchLike;
}

export interface PlacardAndReportRejectionResults {
  reportTenant: RejectedResponseOutcome;
  reportCrossTenant: RejectedResponseOutcome;
  reportUnauthenticated: RejectedResponseOutcome;
  placardListTenantRealmDenied: RejectedResponseOutcome;
  placardTamperedSubjectId: RejectedResponseOutcome;
  placardTamperedSignature: RejectedResponseOutcome;
}

export function extractReportJobId(reportPath: string): string {
  const match = reportPath.match(/\/reports\/([^/?#]+)\/artifact(?:[?#]|$)/);
  const jobId = match?.[1]?.trim();
  if (!jobId) {
    throw new Error(
      `Could not extract jobId from reportPath "${reportPath}".`,
    );
  }
  return decodeURIComponent(jobId);
}

export function requireLiveSessionValue(
  value: string | undefined,
  envKey: string,
): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(
      `Missing required session ${envKey} (must fail, not skip).`,
    );
  }
  return trimmed;
}

/**
 * Builds headers for direct API `@OpenRoute()` controlled-download requests
 * (`/api/downloads/...`). Cloud Run Google identity tokens must travel in
 * `x-serverless-authorization`, never `authorization`, so
 * `BootstrapAuthGuard.populateOpenRouteIdentity` does not try to verify them
 * as DRTS access JWTs (which returns 401 JWT_INVALID).
 */
export function buildControlledDownloadHeaders(
  apiIdToken?: string | null,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const trimmedIdToken = apiIdToken?.trim();
  if (trimmedIdToken) {
    headers["x-serverless-authorization"] = `Bearer ${trimmedIdToken}`;
  }
  return headers;
}

/**
 * Builds headers for direct API calls carrying a Tenant bearer session.
 * When Cloud Run requires a Google identity token, it goes strictly in
 * `x-serverless-authorization` so it never overwrites `authorization`.
 */
export function buildDirectApiSessionHeaders(
  sessionToken: string | undefined,
  apiIdToken?: string | null,
): Record<string, string> {
  const token = requireLiveSessionValue(sessionToken, TENANT_SESSION_ENV_KEY);
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  const trimmedIdToken = apiIdToken?.trim();
  if (trimmedIdToken) {
    headers["x-serverless-authorization"] = `Bearer ${trimmedIdToken}`;
  }
  return headers;
}

export function tamperPlacardDownloadSubjectId(
  downloadUrl: string,
  replacementSubjectId?: string,
): string {
  const parsed = new URL(downloadUrl);
  const pattern = /(\/placard\/)([^/]+)(\/?)$/;
  const match = parsed.pathname.match(pattern);
  if (!match) {
    throw new Error(
      `Placard download URL does not contain /placard/<subjectId>: ${parsed.pathname}`,
    );
  }
  const originalDecoded = decodeURIComponent(match[2]!);
  const nextSubjectId =
    replacementSubjectId?.trim() || `${originalDecoded}-other`;
  if (nextSubjectId === originalDecoded) {
    throw new Error(
      `Replacement placard subjectId must be different from "${originalDecoded}".`,
    );
  }
  parsed.pathname = parsed.pathname.replace(
    pattern,
    `$1${encodeURIComponent(nextSubjectId)}$3`,
  );
  return parsed.toString();
}

export function tamperPlacardDownloadSignature(downloadUrl: string): string {
  const parsed = new URL(downloadUrl);
  const sig = parsed.searchParams.get("sig");
  if (!sig || !sig.trim()) {
    throw new Error(
      "Placard download URL is missing a non-empty sig query parameter.",
    );
  }
  const tampered = sig.endsWith("0")
    ? `${sig.slice(0, -1)}1`
    : `${sig.slice(0, -1)}0`;
  parsed.searchParams.set("sig", tampered);
  return parsed.toString();
}

function hasBinaryFileMagic(bytes: Buffer): boolean {
  if (
    bytes.length >= 5 &&
    bytes.subarray(0, 5).toString("ascii") === "%PDF-"
  ) {
    return true;
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    return true;
  }
  return false;
}

/**
 * Verifies a negative/rejection HTTP response strictly:
 * - exact expected HTTP status (fails on 200 or any other status)
 * - no attachment header, no binary file magic, JSON error-only body (no file content)
 * - exact expected error code (or non-empty error code when expectedErrorCode is omitted)
 * - matching x-drts-candidate-sha (unless requireCandidateSha is explicitly false)
 */
export async function assertRejectedResponse(
  options: AssertRejectedResponseOptions,
): Promise<RejectedResponseOutcome> {
  const {
    label,
    url,
    init = {},
    expectedStatus,
    expectedErrorCode,
    expectedCandidateSha,
    requireCandidateSha = true,
    fetchImpl = fetch,
  } = options;

  const response = await fetchImpl(url, init);
  const contentType = response.headers.get("content-type");
  const contentDisposition = response.headers.get("content-disposition") ?? "";
  const candidateSha = response.headers.get("x-drts-candidate-sha");
  const rawBytes = Buffer.from(await response.arrayBuffer());

  if (response.status !== expectedStatus) {
    throw new Error(
      `${label}: expected status ${expectedStatus}, got ${response.status}.`,
    );
  }

  if (/\battachment\b/i.test(contentDisposition)) {
    throw new Error(
      `${label}: rejection response unexpectedly included attachment content-disposition.`,
    );
  }

  if (hasBinaryFileMagic(rawBytes)) {
    throw new Error(
      `${label}: rejection response unexpectedly returned binary file content.`,
    );
  }

  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json" && !mediaType.endsWith("+json")) {
    throw new Error(
      `${label}: expected JSON error response without file content, got content-type "${contentType ?? ""}".`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf-8"));
  } catch {
    throw new Error(
      `${label}: rejection response body was not valid JSON error payload.`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `${label}: rejection response body must be a JSON error object.`,
    );
  }

  const body = parsed as Record<string, unknown>;
  if (body.ok === true) {
    throw new Error(
      `${label}: rejection response unexpectedly reported ok=true.`,
    );
  }
  for (const field of ["data", "rows", "items", "content", "bytes"] as const) {
    if (body[field] !== undefined) {
      throw new Error(
        `${label}: rejection response unexpectedly included payload field "${field}".`,
      );
    }
  }

  const nestedError =
    body.error && typeof body.error === "object" && !Array.isArray(body.error)
      ? (body.error as Record<string, unknown>)
      : null;
  const nestedCode =
    nestedError && typeof nestedError.code === "string"
      ? nestedError.code
      : null;
  const flatCode =
    typeof body.error === "string" && body.error.trim().length > 0
      ? body.error.trim()
      : null;
  const errorCode = nestedCode ?? flatCode;
  const errorMessage =
    nestedError && typeof nestedError.message === "string"
      ? nestedError.message
      : null;

  if (expectedErrorCode !== undefined) {
    if (errorCode !== expectedErrorCode) {
      throw new Error(
        `${label}: expected error code "${expectedErrorCode}", got "${errorCode ?? "<missing>"}".`,
      );
    }
  } else if (!errorCode) {
    throw new Error(
      `${label}: rejection response did not include an error code.`,
    );
  }

  if (requireCandidateSha) {
    const expectedSha = expectedCandidateSha?.trim();
    if (!expectedSha) {
      throw new Error(
        `${label}: missing expected CANDIDATE_SHA for x-drts-candidate-sha verification.`,
      );
    }
    if (candidateSha !== expectedSha) {
      throw new Error(
        `${label}: mismatch x-drts-candidate-sha (expected "${expectedSha}", got "${candidateSha ?? "<missing>"}").`,
      );
    }
  }

  return {
    status: response.status,
    contentType,
    errorCode,
    errorMessage,
    candidateSha,
  };
}

export async function verifyPlacardAndReportRejections(
  options: VerifyPlacardAndReportRejectionsOptions,
): Promise<PlacardAndReportRejectionResults> {
  const {
    apiOrigin,
    tenantConsoleOrigin,
    reportPath,
    validPlacardDownloadUrl,
    placardDownloadHeaders,
    tenantSession,
    crossTenantSession,
    apiIdToken,
    tenantIdToken,
    candidateSha,
    fetchImpl = fetch,
  } = options;

  const normalizedApiOrigin = apiOrigin?.trim().replace(/\/+$/, "");
  if (!normalizedApiOrigin) {
    throw new Error(
      "Missing SR_LIVE_DOC_LIVE_API_ORIGIN (must fail, not skip).",
    );
  }
  const normalizedTenantOrigin = tenantConsoleOrigin
    ?.trim()
    .replace(/\/+$/, "");
  if (!normalizedTenantOrigin) {
    throw new Error(
      `Missing ${TENANT_CONSOLE_ORIGIN_ENV_KEY} (must fail, not skip).`,
    );
  }

  const validTenantSession = requireLiveSessionValue(
    tenantSession,
    TENANT_SESSION_ENV_KEY,
  );
  const validCrossTenantSession = requireLiveSessionValue(
    crossTenantSession,
    CROSS_TENANT_SESSION_ENV_KEY,
  );
  const expectedSha = candidateSha?.trim();
  if (!expectedSha) {
    throw new Error("Missing CANDIDATE_SHA (must fail, not skip).");
  }

  const jobId = extractReportJobId(reportPath);
  const tenantReportUrl = `${normalizedTenantOrigin}/control-plane-proxy/tenant/reports/${encodeURIComponent(jobId)}/artifact`;

  const makeTenantBffHeaders = (cookieValue?: string) => {
    const headers: Record<string, string> = {};
    if (cookieValue) {
      headers["cookie"] = `drts_tenant_session=${cookieValue}`;
    }
    const trimmedIdToken = tenantIdToken?.trim();
    if (trimmedIdToken) {
      headers["authorization"] = `Bearer ${trimmedIdToken}`;
    }
    return headers;
  };

  const reportTenant = await assertRejectedResponse({
    label: "tenant report artifact rejection",
    url: tenantReportUrl,
    init: { headers: makeTenantBffHeaders(validTenantSession) },
    expectedStatus: 403,
    expectedErrorCode: "REPORT_JOB_TENANT_SCOPE_FORBIDDEN",
    expectedCandidateSha: expectedSha,
    fetchImpl,
  });

  const reportCrossTenant = await assertRejectedResponse({
    label: "cross-tenant report artifact rejection",
    url: tenantReportUrl,
    init: { headers: makeTenantBffHeaders(validCrossTenantSession) },
    expectedStatus: 403,
    expectedErrorCode: "REPORT_JOB_TENANT_SCOPE_FORBIDDEN",
    expectedCandidateSha: expectedSha,
    fetchImpl,
  });

  const reportUnauthenticated = await assertRejectedResponse({
    label: "unauthenticated report artifact rejection",
    url: tenantReportUrl,
    init: { headers: makeTenantBffHeaders(undefined) },
    expectedStatus: 401,
    expectedCandidateSha: expectedSha,
    fetchImpl,
  });

  const placardListTenantRealmDenied = await assertRejectedResponse({
    label: "tenant direct API platform-admin placards rejection",
    url: `${normalizedApiOrigin}/api/platform-admin/placards`,
    init: {
      headers: buildDirectApiSessionHeaders(validTenantSession, apiIdToken),
    },
    expectedStatus: 403,
    expectedErrorCode: "AUTH_REALM_DENIED",
    expectedCandidateSha: expectedSha,
    fetchImpl,
  });

  const effectivePlacardDownloadHeaders =
    placardDownloadHeaders ?? buildControlledDownloadHeaders(apiIdToken);

  const tamperedSubjectUrl = tamperPlacardDownloadSubjectId(
    validPlacardDownloadUrl,
  );
  const placardTamperedSubjectId = await assertRejectedResponse({
    label: "placard download tampered subjectId rejection",
    url: tamperedSubjectUrl,
    init: { headers: effectivePlacardDownloadHeaders },
    expectedStatus: 403,
    expectedErrorCode: "CONTROLLED_DOWNLOAD_SIGNATURE_INVALID",
    expectedCandidateSha: expectedSha,
    fetchImpl,
  });

  const tamperedSigUrl = tamperPlacardDownloadSignature(
    validPlacardDownloadUrl,
  );
  const placardTamperedSignature = await assertRejectedResponse({
    label: "placard download tampered sig rejection",
    url: tamperedSigUrl,
    init: { headers: effectivePlacardDownloadHeaders },
    expectedStatus: 403,
    expectedErrorCode: "CONTROLLED_DOWNLOAD_SIGNATURE_INVALID",
    expectedCandidateSha: expectedSha,
    fetchImpl,
  });

  return {
    reportTenant,
    reportCrossTenant,
    reportUnauthenticated,
    placardListTenantRealmDenied,
    placardTamperedSubjectId,
    placardTamperedSignature,
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  void (
    process.argv[2] === "bank-login"
      ? runBankLoginCommand(process.env)
      : runTenantSessionCommand(process.argv[2], process.env)
  ).then((code) => {
    process.exitCode = code;
  });
