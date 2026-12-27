/**
 * Standalone shared-dev bank statement signature and public-key check.
 *
 * Uses the deployed bank console's demo login (BANK_CONSOLE_DEMO_LOGIN=true)
 * solely to verify:
 *   1. A statement PDF downloaded from /statements passes the unmodified
 *      independent verifier (verify_artifact.py) against the repository's
 *      public key (confirming the public key pairs with the deployed signer).
 *   2. bank_ops_viewer, role-parameter tampering, and forged sessions are
 *      rejected with HTTP 403 FORBIDDEN and no file content.
 *   3. Every HTTP response reports x-drts-candidate-sha == CANDIDATE_SHA.
 *
 * Writes a separate receipt (mode: "shared_dev_bank_check",
 * role_source: "dev_demo_login", official_acceptance_satisfied: false).
 * It never populates SR_LIVE_DOC_LIVE_SESSION_COOKIE* variables, never runs
 * or satisfies the 5 official live cases, and never creates missing data.
 */
import { createPublicKey } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as runner from "./live-document-runner.ts";

// tsx loads the .ts file as CommonJS, so its exports are on `default`; vitest
// provides them directly.
const {
  assertRejectedResponse,
  BANK_SESSION_COOKIE,
  downloadArtifact,
  liveSigningGatePassed,
  requestBankDemoLogin,
  resolveRuntimeShaBinding,
  runIndependentBankVerifier,
  sha256Hex,
} = runner.default ?? runner;

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_VERIFIER_SCRIPT_PATH = resolve(
  HERE,
  "../../../unit/system-remediation/sr-bank-003/verify_artifact.py",
);

export const MISSING_REAL_ROLE_SESSIONS = Object.freeze([
  "SR_LIVE_DOC_LIVE_SESSION_COOKIE",
  "SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER",
  "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
]);

export const DEMO_LOGIN_LIMITATION =
  "Uses the shared dev demo login (BANK_CONSOLE_DEMO_LOGIN=true), which signs whichever bank and role the caller names without checking a real identity. Passing proves only public-key pairing, valid PDF signature, and route denials; it does not prove that a real person was granted these roles or that production sign-in issues them.";

const CREDENTIAL_PATTERN = /^[A-Za-z0-9._~+/=-]+$/;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;
const BANK_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;

function isLoopbackHttpOrigin(origin) {
  try {
    const parsed = new URL(origin);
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

function normalizeBankOrigin(raw) {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed.startsWith("https://") && !isLoopbackHttpOrigin(trimmed)) {
    throw new Error(
      "SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN must be an https origin (or loopback http origin in tests).",
    );
  }
  return trimmed;
}

function decodeHtmlEntities(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function maskBankCookie(cookie) {
  let decoded = cookie;
  try {
    decoded = decodeURIComponent(cookie);
  } catch {
    // Keep raw value if not URI-encoded.
  }
  const dot = decoded.lastIndexOf(".");
  const signature = dot >= 0 ? decoded.slice(dot + 1) : "";
  const values = [cookie, decoded, ...(signature ? [signature] : [])];
  // `%` starts an escape sequence in a GitHub workflow command.
  for (const value of new Set(values)) {
    console.log(`::add-mask::${value.replaceAll("%", "%25")}`);
  }
}

function formatSafeSha(value) {
  return value && /^[0-9a-f]{40}$/i.test(value)
    ? value
    : "<missing or invalid>";
}

/**
 * Computes SHA-256 fingerprint of a PEM-encoded public key in SPKI DER form.
 * Throws if empty or unreadable.
 */
export function fingerprintPublicKeyPem(pem) {
  const trimmed = typeof pem === "string" ? pem.trim() : "";
  if (!trimmed) {
    throw new Error("Public key PEM is empty.");
  }
  try {
    const der = createPublicKey(trimmed).export({
      type: "spki",
      format: "der",
    });
    return sha256Hex(der);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid PEM";
    throw new Error(`Public key PEM could not be parsed: ${detail}`);
  }
}

export class MissingStatementError extends Error {
  constructor(message, missingItem) {
    super(message);
    this.name = "MissingStatementError";
    this.missingItem = missingItem;
  }
}

/**
 * Finds the first product-rendered statement download link in `/statements` HTML.
 * Rejects external/malformed links and bank mismatches. Never fabricates links.
 */
export function discoverStatementDownloadLink(html, bankCode) {
  if (typeof html !== "string" || !html) {
    throw new MissingStatementError(
      "No statement download link found: /statements returned empty HTML.",
      "available_signed_statement_pdf",
    );
  }

  const anchorPattern = /<a\b([^>]*)>/gi;
  let match;
  while ((match = anchorPattern.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    if (
      !/\bdata-drt-operation\s*=\s*(?:"bank-statement-download"|'bank-statement-download'|bank-statement-download)/i.test(
        attrs,
      )
    ) {
      continue;
    }
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
      attrs,
    );
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
    const downloadHref = decodeHtmlEntities(rawHref).trim();
    if (!downloadHref.startsWith("/artifacts/statements/")) {
      throw new Error(
        `Statement download link on /statements must be a relative /artifacts/statements/ path, got "${downloadHref || "<empty>"}".`,
      );
    }
    let parsed;
    try {
      parsed = new URL(downloadHref, "https://bank-console.local");
    } catch {
      throw new Error(
        `Statement download link on /statements is malformed: "${downloadHref}".`,
      );
    }
    if (parsed.origin !== "https://bank-console.local") {
      throw new Error(
        "Statement download link on /statements must be a relative path on the bank console origin.",
      );
    }
    const pathMatch = /^\/artifacts\/statements\/([^/?#]+?)(?:\.pdf)?$/i.exec(
      parsed.pathname,
    );
    if (!pathMatch?.[1]) {
      throw new Error(
        `Statement download link path does not contain a statement ID: "${parsed.pathname}".`,
      );
    }
    const hrefBank = parsed.searchParams.get("bank");
    if (hrefBank && hrefBank !== bankCode) {
      throw new Error(
        `Statement download link bank "${hrefBank}" does not match requested bank "${bankCode}".`,
      );
    }
    return {
      statementId: decodeURIComponent(pathMatch[1]),
      downloadPath: parsed.pathname,
      downloadHref: `${parsed.pathname}${parsed.search}`,
    };
  }

  const normalizedHtml = html.replace(/<!--[\s\S]*?-->/g, "");
  if (
    /\bdata-drt-access-state\s*=\s*(?:"permission-denied"|'permission-denied'|permission-denied)/i.test(
      normalizedHtml,
    )
  ) {
    throw new Error(
      `GET /statements denied access (data-drt-access-state="permission-denied") for bank "${bankCode}": unknown bank code or tenant scope mismatch.`,
    );
  }

  const degradedCalloutMatch =
    /<section\b[^>]*class\s*=\s*["'][^"']*\bcallout-panel\b[^"']*["'][^>]*>\s*<strong>\s*(?:API degraded|API 異常降級)\s*<\/strong>\s*<p>([\s\S]*?)<\/p>/i.exec(
      normalizedHtml,
    );
  const degradedTextMatch =
    /Partially degraded:\s*endpoints unavailable\s*\([^)]+\)\.?/i.exec(
      normalizedHtml,
    );
  if (degradedCalloutMatch || degradedTextMatch) {
    const rawDetail = degradedCalloutMatch?.[1] ?? degradedTextMatch?.[0] ?? "";
    const detail = decodeHtmlEntities(rawDetail.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
    throw new Error(
      `GET /statements reported upstream API unavailable for bank "${bankCode}": ${detail || "API degraded"}.`,
    );
  }

  const unavailableCount = (
    normalizedHtml.match(
      /data-drt-artifact-state\s*=\s*["']unavailable["']/gi,
    ) ?? []
  ).length;
  const expiredCount = (
    normalizedHtml.match(/data-drt-artifact-state\s*=\s*["']expired["']/gi) ??
    []
  ).length;
  const details = [];
  if (unavailableCount > 0) details.push(`${unavailableCount} unavailable`);
  if (expiredCount > 0) details.push(`${expiredCount} expired`);
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  throw new MissingStatementError(
    `No downloadable statement link found on /statements for bank "${bankCode}"${suffix}. Refusing to create data.`,
    `available_signed_statement_pdf (${bankCode})`,
  );
}

function summarizeVerifierFailure(verifierOutcome) {
  if (verifierOutcome.diagnostic) {
    return `Independent verifier failed (${verifierOutcome.diagnostic}): could not parse PDF or detached signature manifest.`;
  }
  if (verifierOutcome.signatureStatus === "UNSIGNED") {
    return "Downloaded statement PDF is explicitly UNSIGNED; live signing verification failed.";
  }
  if (verifierOutcome.hashMatch === false) {
    return "Downloaded statement PDF SHA-256 mismatch (content tampered or corrupted after signing).";
  }
  if (verifierOutcome.signatureVerified === false) {
    return `PDF signature verification failed (public key mismatch or invalid signature). Supplied public key SHA-256: ${verifierOutcome.publicKeyFingerprint ?? "none or unreadable"}. Response key ID: ${verifierOutcome.responseKeyId ?? "none or invalid"}.`;
  }
  return `Independent verifier exited with code ${verifierOutcome.exitCode} (status=${verifierOutcome.signatureStatus}).`;
}

function buildRejectionReceipt(outcome) {
  return {
    passed: true,
    status: outcome.status,
    error_code: outcome.errorCode,
    candidate_sha: outcome.candidateSha,
    response_contains_file_content: false,
  };
}

/**
 * Runs the standalone shared-dev bank check and writes its receipt JSON.
 * Returns 0 only when every check passes; otherwise returns 1.
 */
export async function runSharedDevBankCheck({
  env = process.env,
  fetchImpl = fetch,
  verifierScriptPath = DEFAULT_VERIFIER_SCRIPT_PATH,
} = {}) {
  const { runtimeSha, workflowSha } = resolveRuntimeShaBinding(env);
  const bankCode = (env.SR_LIVE_DOC_LIVE_BANK_CODE || "acme").trim();
  const evidencePath = env.SR_LIVE_DOC_BANK_CHECK_EVIDENCE;
  const execLogPath = env.SR_LIVE_DOC_EXECUTION_LOG_PATH;
  const verifyArtifactPath =
    "tests/unit/system-remediation/sr-bank-003/verify_artifact.py";
  const verifyArtifactSha256 =
    verifierScriptPath && existsSync(verifierScriptPath)
      ? sha256Hex(readFileSync(verifierScriptPath))
      : null;

  const logSafe = (line, print = console.log) => {
    print(line);
    if (execLogPath) {
      mkdirSync(dirname(execLogPath), { recursive: true });
      appendFileSync(execLogPath, `${line}\n`);
    }
  };

  const receipt = {
    mode: "shared_dev_bank_check",
    status: "failed",
    candidate_sha: runtimeSha,
    workflow_sha: workflowSha,
    tool_sha: workflowSha,
    verify_artifact_path: verifyArtifactPath,
    verify_artifact_sha256: verifyArtifactSha256,
    checked_at: new Date().toISOString(),
    bank_console_origin:
      (env.SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN ?? "").trim() || null,
    bank_code: bankCode || null,
    role_source: "dev_demo_login",
    official_acceptance_satisfied: false,
    limitation: DEMO_LOGIN_LIMITATION,
    missing_real_role_sessions: [...MISSING_REAL_ROLE_SESSIONS],
    missing_for_official_acceptance: [
      ...MISSING_REAL_ROLE_SESSIONS,
      "official_5_case_live_acceptance_run",
    ],
    statement_id: null,
    statement_download_path: null,
    pdf_sha256: null,
    pdf_byte_length: null,
    public_key_fingerprint: null,
    response_key_id: null,
    verification: null,
    rejections: {
      bank_ops_viewer: null,
      bank_ops_viewer_role_tampering: null,
      forged_session: null,
    },
    missing_items: [],
    errors: [],
  };

  try {
    // Defense in depth: never mix standalone bank check with live_target_origin.
    if ((env.SR_LIVE_DOC_LIVE_TARGET_ORIGIN ?? "").trim() !== "") {
      throw new Error(
        "shared_dev_bank_check_origin and live_target_origin are mutually exclusive; do not run both in one workflow dispatch.",
      );
    }

    const candidateSha = (env.CANDIDATE_SHA ?? "").trim();
    if (!FULL_SHA_PATTERN.test(candidateSha)) {
      throw new Error("CANDIDATE_SHA must be a full 40-character commit SHA.");
    }

    if (!FULL_SHA_PATTERN.test(workflowSha)) {
      throw new Error("WORKFLOW_SHA must be a full 40-character commit SHA.");
    }

    if (!verifyArtifactSha256) {
      receipt.missing_items.push("verify_artifact.py");
      throw new Error(
        "Missing independent verifier script verify_artifact.py.",
      );
    }

    const origin = normalizeBankOrigin(
      env.SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN,
    );
    receipt.bank_console_origin = origin;

    if (!bankCode || !BANK_CODE_PATTERN.test(bankCode)) {
      throw new Error(
        "SR_LIVE_DOC_LIVE_BANK_CODE must contain only letters, digits, hyphens, or underscores.",
      );
    }

    const idToken = (env.SR_LIVE_DOC_ID_TOKEN_BANK_CHECK ?? "").trim();
    if (!idToken || !CREDENTIAL_PATTERN.test(idToken)) {
      receipt.missing_items.push("SR_LIVE_DOC_ID_TOKEN_BANK_CHECK");
      throw new Error("Missing or unusable SR_LIVE_DOC_ID_TOKEN_BANK_CHECK.");
    }

    const publicKeyPath = (env.SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH ?? "").trim();
    if (!publicKeyPath || !existsSync(publicKeyPath)) {
      receipt.missing_items.push("SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM");
      throw new Error(
        "Missing public key file at SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH (SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM must be configured).",
      );
    }

    const publicKeyPem = readFileSync(publicKeyPath, "utf-8");
    let publicKeyFingerprint;
    try {
      publicKeyFingerprint = fingerprintPublicKeyPem(publicKeyPem);
    } catch (error) {
      receipt.missing_items.push("valid_public_key_pem");
      throw error;
    }
    receipt.public_key_fingerprint = publicKeyFingerprint;

    // 1. Obtain demo sessions for bank_finance and bank_ops_viewer.
    const cookies = {};
    for (const role of ["bank_finance", "bank_ops_viewer"]) {
      const cookie = await requestBankDemoLogin(
        {
          targetOrigin: origin,
          idToken,
          bankCode,
          candidateSha,
          role,
        },
        fetchImpl,
      );
      maskBankCookie(cookie);
      if (env.GITHUB_OUTPUT) {
        appendFileSync(env.GITHUB_OUTPUT, `${role}=${cookie}\n`);
      }
      cookies[role] = cookie;
    }
    logSafe(
      `shared-dev bank check: obtained demo sessions for bank_finance and bank_ops_viewer (bank=${bankCode}).`,
    );

    // 2. Discover a real statement download link from /statements (read-only GET).
    const statementsResponse = await fetchImpl(
      `${origin}/statements?bank=${encodeURIComponent(bankCode)}&locale=en`,
      {
        headers: {
          cookie: `${BANK_SESSION_COOKIE}=${cookies.bank_finance}`,
          authorization: `Bearer ${idToken}`,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      },
    ).catch(() => {
      throw new Error("Could not reach /statements on the bank console.");
    });

    if (statementsResponse.status !== 200) {
      throw new Error(
        `GET /statements returned HTTP ${statementsResponse.status}, expected 200.`,
      );
    }
    const statementsSha = statementsResponse.headers.get(
      "x-drts-candidate-sha",
    );
    if (statementsSha !== candidateSha) {
      throw new Error(
        `GET /statements mismatch x-drts-candidate-sha (expected "${candidateSha}", got "${formatSafeSha(statementsSha)}").`,
      );
    }
    const statementsHtml = await statementsResponse.text();
    let statement;
    try {
      statement = discoverStatementDownloadLink(statementsHtml, bankCode);
    } catch (error) {
      if (error instanceof MissingStatementError) {
        receipt.missing_items.push(error.missingItem);
      }
      throw error;
    }
    receipt.statement_id = statement.statementId;
    receipt.statement_download_path = statement.downloadPath;
    logSafe(
      `shared-dev bank check: discovered statement ${statement.statementId}.`,
    );

    // 3. Download the PDF via shared live-document-runner.ts helper.
    const downloadOutcome = await downloadArtifact(
      `${origin}${statement.downloadHref}`,
      {
        headers: {
          cookie: `${BANK_SESSION_COOKIE}=${cookies.bank_finance}`,
          authorization: `Bearer ${idToken}`,
        },
        redirect: "manual",
      },
      fetchImpl,
    );
    if (
      downloadOutcome.status !== 200 ||
      !downloadOutcome.bytes ||
      downloadOutcome.bytes.length === 0
    ) {
      throw new Error(
        `Statement download failed: HTTP ${downloadOutcome.status}${downloadOutcome.errorCode ? ` (${downloadOutcome.errorCode})` : ""}.`,
      );
    }
    if (downloadOutcome.candidateSha !== candidateSha) {
      throw new Error(
        `Statement PDF download mismatch x-drts-candidate-sha (expected "${candidateSha}", got "${formatSafeSha(downloadOutcome.candidateSha)}").`,
      );
    }
    if (!downloadOutcome.pdfManifest) {
      throw new Error(
        `Expected application/pdf statement response, got "${downloadOutcome.contentType ?? "<missing>"}".`,
      );
    }

    receipt.pdf_sha256 = sha256Hex(downloadOutcome.bytes);
    receipt.pdf_byte_length = downloadOutcome.bytes.length;

    // 4. Verify the downloaded PDF with the unmodified independent verifier.
    const verifierOutcome = runIndependentBankVerifier({
      verifierScriptPath,
      artifactBytes: downloadOutcome.bytes,
      pdfManifest: downloadOutcome.pdfManifest,
      publicKeyPem,
    });
    const verificationPassed = liveSigningGatePassed(verifierOutcome);
    receipt.response_key_id = verifierOutcome.responseKeyId;
    receipt.public_key_fingerprint =
      verifierOutcome.publicKeyFingerprint ?? publicKeyFingerprint;
    receipt.verification = {
      verifier_script: verifyArtifactPath,
      verifier_script_sha256: verifyArtifactSha256,
      passed: verificationPassed,
      exit_code: verifierOutcome.exitCode,
      hash_match: verifierOutcome.hashMatch,
      signature_status: verifierOutcome.signatureStatus,
      signature_verified: verifierOutcome.signatureVerified,
      diagnostic: verifierOutcome.diagnostic ?? null,
    };

    if (!verificationPassed) {
      throw new Error(summarizeVerifierFailure(verifierOutcome));
    }
    logSafe(
      `shared-dev bank check: verify_artifact.py passed (statement=${statement.statementId}, key_id=${receipt.response_key_id}, pubkey_sha256=${receipt.public_key_fingerprint}).`,
    );

    // 5. Verify route rejections return 403 FORBIDDEN without file content.
    const baseRejectUrl = `${origin}${statement.downloadPath}?bank=${encodeURIComponent(bankCode)}`;

    const viewerOutcome = await assertRejectedResponse({
      label: "bank_ops_viewer statement download rejection",
      url: baseRejectUrl,
      init: {
        headers: {
          cookie: `${BANK_SESSION_COOKIE}=${cookies.bank_ops_viewer}`,
          authorization: `Bearer ${idToken}`,
        },
        redirect: "manual",
      },
      expectedStatus: 403,
      expectedErrorCode: "FORBIDDEN",
      expectedCandidateSha: candidateSha,
      requireCandidateSha: true,
      fetchImpl,
    });
    if (
      !viewerOutcome.errorMessage?.includes(
        "is not authorized to export statements",
      )
    ) {
      throw new Error(
        "bank_ops_viewer rejection did not return the expected export-authorization denial message.",
      );
    }
    receipt.rejections.bank_ops_viewer = buildRejectionReceipt(viewerOutcome);

    const tamperingOutcome = await assertRejectedResponse({
      label: "bank_ops_viewer role tampering rejection",
      url: `${baseRejectUrl}&role=bank_finance`,
      init: {
        headers: {
          cookie: `${BANK_SESSION_COOKIE}=${cookies.bank_ops_viewer}`,
          authorization: `Bearer ${idToken}`,
        },
        redirect: "manual",
      },
      expectedStatus: 403,
      expectedErrorCode: "FORBIDDEN",
      expectedCandidateSha: candidateSha,
      requireCandidateSha: true,
      fetchImpl,
    });
    if (
      !tamperingOutcome.errorMessage?.includes(
        "Role parameter tampering detected",
      )
    ) {
      throw new Error(
        "bank_ops_viewer role tampering rejection did not return the expected tampering message.",
      );
    }
    receipt.rejections.bank_ops_viewer_role_tampering =
      buildRejectionReceipt(tamperingOutcome);

    const forgedCookieValue = `bank_finance:${bankCode}.${"0".repeat(64)}`;
    const forgedOutcome = await assertRejectedResponse({
      label: "forged session statement download rejection",
      url: baseRejectUrl,
      init: {
        headers: {
          cookie: `${BANK_SESSION_COOKIE}=${forgedCookieValue}`,
          authorization: `Bearer ${idToken}`,
        },
        redirect: "manual",
      },
      expectedStatus: 403,
      expectedErrorCode: "FORBIDDEN",
      expectedCandidateSha: candidateSha,
      requireCandidateSha: true,
      fetchImpl,
    });
    if (
      !forgedOutcome.errorMessage?.includes(
        "Invalid or forged session signature",
      )
    ) {
      throw new Error(
        "Forged session rejection did not return the expected forged-signature message.",
      );
    }
    receipt.rejections.forged_session = buildRejectionReceipt(forgedOutcome);

    receipt.status = "passed";
    logSafe(
      "shared-dev bank check: all rejection checks returned HTTP 403 FORBIDDEN without file content.",
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    receipt.errors.push(message);
    logSafe(`::error::${message}`, console.error);
  } finally {
    if (evidencePath) {
      mkdirSync(dirname(evidencePath), { recursive: true });
      writeFileSync(evidencePath, JSON.stringify(receipt, null, 2) + "\n");
    }
  }

  return receipt.status === "passed" ? 0 : 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await runSharedDevBankCheck();
}
