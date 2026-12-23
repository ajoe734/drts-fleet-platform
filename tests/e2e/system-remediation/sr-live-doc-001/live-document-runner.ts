import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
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

/**
 * Pass the original bytes to SR-BANK-003. PDF metadata travels separately
 * from the file and from the externally authorized public key.
 */
export function runIndependentBankVerifier(
  options: RunIndependentBankVerifierOptions,
): IndependentVerifierOutcome {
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
  return deepToCamelCase(rawJobDetail) as Record<string, unknown>;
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
