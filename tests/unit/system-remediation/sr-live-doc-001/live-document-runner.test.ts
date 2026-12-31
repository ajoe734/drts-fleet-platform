import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { spawn } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { NextRequest } from "next/server";

import { getIamTenantRoleScopes } from "@drts/contracts";
import { ApiRequestError } from "../../../../apps/api/src/common/api-envelope";
import { BootstrapAuthGuard } from "../../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { JwtAuthService } from "../../../../apps/api/src/common/auth/jwt-auth.service";
import { verifyControlledDownloadSignature } from "../../../../apps/api/src/common/controlled-download";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { AuthController } from "../../../../apps/api/src/modules/auth/auth.controller";
import { GoogleWorkloadIdentityAdapter } from "../../../../apps/api/src/modules/auth/google-workload-identity.adapter";
import { BillingSettlementController } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.controller";
import { BillingSettlementService } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { ControlledDownloadController } from "../../../../apps/api/src/modules/controlled-download/controlled-download.controller";
import { InMemoryDocumentArtifactStore } from "../../../../apps/api/src/common/document-artifacts";
import { createControlledDownloadMetadata } from "../../../../apps/api/src/common/controlled-download";
import { IdentityRepository } from "../../../../apps/api/src/modules/identity/identity.repository";
import {
  buildArtifactText,
  createPdfSignatureHeaders,
} from "../../../../apps/bank-console-web/app/artifacts/artifact-crypto";
import {
  BANK_CONSOLE_SESSION_COOKIE,
  resolveServerSessionRole,
  verifySessionRole,
} from "../../../../apps/bank-console-web/lib/session";
import {
  liveOrigin,
  MailboxHelperError,
} from "../../../e2e/agency-portal-business/shared-dev-password-journey-live";
import {
  SECOND_TENANT_ID,
  SECOND_TENANT_MEMBER,
  SECOND_TENANT_SESSION_ENV,
  SECOND_TENANT_SPEC,
  runSecondTenantCommand,
} from "../../../e2e/shared-dev-second-tenant/second-tenant-session";
import {
  assertRejectedResponse,
  BANK_LOGIN_ROLES,
  BANK_LOGIN_SOURCES,
  BANK_SESSION_COOKIE,
  buildControlledDownloadHeaders,
  buildDirectApiSessionHeaders,
  downloadArtifact,
  extractReportJobId,
  issueTenantSession,
  listMissingLiveInputs,
  LIVE_CASE_TIMEOUT_MS,
  liveSigningGatePassed,
  resolveRuntimeShaBinding,
  revokeTenantSession,
  runIndependentBankVerifier,
  sha256Hex,
  tamperPlacardDownloadSignature,
  tamperPlacardDownloadSubjectId,
  TENANT_ACCEPTANCE_IDENTITY,
  TENANT_SESSION_ENV_KEY,
  verifyPlacardAndReportRejections,
  verifyTenantSession,
  type FetchLike,
} from "../../../e2e/system-remediation/sr-live-doc-001/live-document-runner";

const VERIFIER_SCRIPT_PATH = join(
  __dirname,
  "../sr-bank-003/verify_artifact.py",
);

const repoRoot = resolve(__dirname, "../../../..");

// Same approach as live-document-gate.test.ts: read the workflow with
// ESLint's own YAML dependency and run its steps as written.
const requireHere = createRequire(import.meta.url);
const { load } = createRequire(requireHere.resolve("eslint/package.json"))(
  "js-yaml",
) as { load: (source: string) => unknown };
const workflowText = readFileSync(
  join(repoRoot, ".github/workflows/live-document-acceptance.yml"),
  "utf8",
);
const { acceptance } = (
  load(workflowText) as {
    jobs: {
      acceptance: {
        env: Record<string, string>;
        steps: {
          name?: string;
          id?: string;
          if?: string;
          run?: string;
          env?: Record<string, string>;
          with?: Record<string, unknown>;
        }[];
      };
    };
  }
).jobs;
const stepIndex = (key: string) =>
  acceptance.steps.findIndex((step) => step.id === key || step.name === key);
const step = (key: string) => acceptance.steps[stepIndex(key)]!;

/** Runs one workflow step's script with only the environment given here. */
async function runWorkflowStep(
  key: string,
  env: Record<string, string>,
  cwd = repoRoot,
) {
  const child = spawn("bash", ["-e", "-c", step(key).run!], {
    cwd,
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env },
    timeout: 60_000,
  });
  const [stdout, stderr, status] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    new Promise<number | null>((done) => child.on("close", done)),
  ]);
  return { status, stdout, stderr };
}

function fakeFetch(response: Response): FetchLike {
  return (async () => response) as unknown as FetchLike;
}

describe("SR-LIVE-DOC-001-DEV: bank statement download", () => {
  const bankOrigin = "https://bank.example.invalid";
  const statementPath = "/artifacts/statements/2026-08.pdf";
  const statementUrl = `${bankOrigin}${statementPath}?bank=offline`;
  const candidateSha = "a".repeat(40);

  beforeEach(() => {
    vi.stubEnv("SR_LIVE_DOC_LIVE_TARGET_ORIGIN", bankOrigin);
    vi.stubEnv("SR_LIVE_DOC_LIVE_STATEMENT_PATH", statementPath);
    vi.stubEnv("CANDIDATE_SHA", candidateSha);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function renderStatement(tenantId: string) {
    const service = new BillingSettlementService(
      new AuditNotificationService(),
    );
    await service.handleOwnedMobilityTripCompleted({
      tenantId,
      driverId: "driver-offline",
      orderId: "trip-offline",
      bookingId: null,
      completedAt: "2026-08-10T03:00:00Z",
      grossEarning: { amountMinor: 120000, currency: "TWD" },
      orderSource: "portal",
      serviceBucket: "business_dispatch",
      businessDispatchSubtype: "credit_card_airport_transfer",
      costCenterCode: null,
      riderId: null,
      partnerId: "issuer-offline",
      partnerProgramId: null,
      partnerEntrySlug: null,
      eligibilityVerificationId: null,
      issuerAuthorizationRef: "auth-offline",
      benefitReference: "benefit-offline",
    });
    const controller = new BillingSettlementController(service);
    const headers = new Headers();
    const file = await controller.downloadTenantSettlementStatementArtifact(
      "2026-08",
      tenantId,
      "request-offline",
      {
        authMode: "bootstrap_headers",
        actorType: "tenant_admin",
        actorId: "finance-offline",
        realm: "tenant",
        tenantId,
        roleFamilies: ["tenant"],
        roles: ["tenant_finance_admin"],
        scopes: [...(getIamTenantRoleScopes("tenant_finance_admin") ?? [])],
        requestId: "request-offline",
      },
      { setHeader: (name, value) => headers.set(name, value) },
    );

    // Stand in for HTTP and the bank console's forwarding boundary only.
    const bytes = await buffer(file.getStream());
    headers.set("content-type", file.getHeaders().type ?? "");
    headers.delete("x-drts-download-url");
    headers.set("x-drts-candidate-sha", candidateSha);
    return { bytes, headers };
  }

  it("verifies the PDF download HMAC but rejects the same bytes without a detached signature", async () => {
    const tenantId = "tenant-offline";
    const signingSecret = randomBytes(32).toString("hex");
    vi.stubEnv("CONTROLLED_DOWNLOAD_SIGNING_SECRET", signingSecret);
    const { bytes, headers } = await renderStatement(tenantId);
    const download = await downloadArtifact(
      statementUrl,
      {},
      fakeFetch(new Response(new Uint8Array(bytes), { headers })),
    );
    expect(download.status).toBe(200);
    expect(download.candidateSha).toBe(candidateSha);
    expect(download.contentType).toBe("application/pdf");
    expect(download.bytes!.equals(bytes)).toBe(true);
    expect(download.bytes!.subarray(0, 5).toString()).toBe("%PDF-");
    const claims = {
      kind: "report",
      subjectId: headers.get("x-drts-artifact-id")!,
      manifestHash: headers.get("x-drts-artifact-sha256")!,
      signedAt: headers.get("x-drts-signed-at")!,
      expiresAt: headers.get("x-drts-expires-at")!,
      keyId: headers.get("x-drts-signature-key-id")!,
      signatureVersion: Number(headers.get("x-drts-signature-version")),
      signature: headers.get("x-drts-signature")!,
    };
    expect(claims.subjectId).toBe(`settlement-statement-${tenantId}-2026-08`);
    expect(claims.manifestHash).toBe(sha256Hex(download.bytes!));
    expect(claims.signature).toMatch(/^[a-f0-9]{64}$/);
    expect(
      verifyControlledDownloadSignature(claims, { signingSecret }),
    ).toEqual({
      ok: true,
    });
    const statementHash = headers.get("x-drts-statement-manifest-hash")!;
    expect(statementHash).toMatch(/^[a-f0-9]{64}$/);
    expect(
      verifyControlledDownloadSignature(
        { ...claims, manifestHash: statementHash },
        { signingSecret },
      ),
    ).toEqual({ ok: false, reason: "signature_invalid" });

    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const outcome = runIndependentBankVerifier({
      verifierScriptPath: VERIFIER_SCRIPT_PATH,
      artifactBytes: download.bytes!,
      pdfManifest: download.pdfManifest,
      publicKeyPem: publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
    });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.stderr).toContain("INVALID_PDF_MANIFEST");
    expect(outcome.stdout).toBe("");
    expect(outcome.signatureStatus).toBe("UNKNOWN");
    expect(outcome.signatureVerified).toBeNull();
    expect(liveSigningGatePassed(outcome)).toBe(false);
    expect(outcome.diagnostic).toBe("INVALID_PDF_MANIFEST");
    expect(outcome.hashMatch).toBeNull();
  });

  it("verifies detached signatures on the rendered statement only with the independently supplied key", async () => {
    vi.stubEnv(
      "CONTROLLED_DOWNLOAD_SIGNING_SECRET",
      randomBytes(32).toString("hex"),
    );
    const { bytes, headers } = await renderStatement("tenant-offline");
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    // Build a source response with the bank route's production signer.
    vi.stubEnv("BANK_ARTIFACT_SIGNING_PRIVATE_KEY", privateKey);
    vi.stubEnv("BANK_ARTIFACT_SIGNING_KEY_ID", "offline-pdf");
    for (const [name, value] of Object.entries(
      createPdfSignatureHeaders(bytes),
    )) {
      headers.set(name, value);
    }
    vi.stubEnv("BANK_ARTIFACT_SIGNING_PRIVATE_KEY", undefined);
    headers.set("x-drts-pdf-public-key", publicKey.replaceAll("\n", "\\n"));
    const download = await downloadArtifact(
      statementUrl,
      {},
      fakeFetch(new Response(new Uint8Array(bytes), { headers })),
    );
    const options = {
      verifierScriptPath: VERIFIER_SCRIPT_PATH,
      artifactBytes: download.bytes!,
      pdfManifest: download.pdfManifest,
      publicKeyPem: publicKey,
    };
    const valid = runIndependentBankVerifier(options);
    expect(valid, valid.stderr).toMatchObject({
      exitCode: 0,
      hashMatch: true,
      signatureStatus: "SIGNED",
      signatureVerified: true,
    });
    expect(liveSigningGatePassed(valid)).toBe(true);
    const manifest = download.pdfManifest!;
    expect(manifest).toEqual({
      version: "1",
      status: "SIGNED",
      algorithm: "RSASSA-PKCS1-v1_5-SHA256",
      keyId: "offline-pdf",
      sha256: sha256Hex(bytes),
      signature: headers.get("x-drts-pdf-signature"),
    });

    const wrongKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .publicKey.export({ type: "spki", format: "pem" })
      .toString();
    for (const publicKeyPem of [null, wrongKey]) {
      const rejected = runIndependentBankVerifier({ ...options, publicKeyPem });
      expect(rejected.hashMatch).toBe(true);
      expect(rejected.signatureVerified).toBe(false);
      expect(liveSigningGatePassed(rejected)).toBe(false);
    }
    const altered = Buffer.from(bytes);
    altered[altered.length - 1] = altered[altered.length - 1]! ^ 1;
    for (const sha256 of [manifest.sha256, sha256Hex(altered)]) {
      const rejected = runIndependentBankVerifier({
        ...options,
        artifactBytes: altered,
        pdfManifest: { ...manifest, sha256 },
      });
      expect(rejected.hashMatch).toBe(sha256 !== manifest.sha256);
      expect(rejected.signatureStatus).toBe("TAMPERED");
      expect(liveSigningGatePassed(rejected)).toBe(false);
    }

    for (const pdfManifest of [
      null,
      { ...manifest, signature: null },
      { ...manifest, signature: headers.get("x-drts-signature") },
      { ...manifest, sha256: null },
      { ...manifest, sha256: headers.get("x-drts-statement-manifest-hash") },
      { ...manifest, version: "2" },
      { ...manifest, algorithm: "HMAC-SHA256" },
      { ...manifest, keyId: null },
      { ...manifest, status: null },
    ]) {
      const rejected = runIndependentBankVerifier({ ...options, pdfManifest });
      expect(rejected.exitCode).toBe(1);
      expect(liveSigningGatePassed(rejected)).toBe(false);
    }

    const unsigned = runIndependentBankVerifier({
      ...options,
      pdfManifest: {
        ...manifest,
        status: "UNSIGNED",
        signature: null,
        algorithm: "NONE",
        keyId: "NONE",
      },
    });
    expect(unsigned).toMatchObject({
      exitCode: 1,
      signatureStatus: "UNSIGNED",
      hashMatch: true,
      signatureVerified: null,
    });
    expect(liveSigningGatePassed(unsigned)).toBe(false);
  });

  it("names the supplied key and the response's key ID only when the signature is not verified", () => {
    const newKey = () => {
      const { privateKey, publicKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
      });
      return {
        privatePem: privateKey
          .export({ type: "pkcs8", format: "pem" })
          .toString(),
        publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
        // What `openssl pkey -pubin -outform DER | sha256sum` prints.
        fingerprint: createHash("sha256")
          .update(publicKey.export({ type: "spki", format: "der" }))
          .digest("hex"),
      };
    };
    const signer = newKey();
    const other = newKey();
    const bytes = Buffer.from("%PDF-1.7\nOFFLINE STATEMENT\n%%EOF\n");
    vi.stubEnv("BANK_ARTIFACT_SIGNING_PRIVATE_KEY", signer.privatePem);
    vi.stubEnv("BANK_ARTIFACT_SIGNING_KEY_ID", "offline-pdf");
    const signed = new Headers(createPdfSignatureHeaders(bytes));
    const pdfManifest = {
      version: "1",
      status: "SIGNED",
      algorithm: signed.get("x-drts-pdf-signature-algorithm"),
      keyId: signed.get("x-drts-pdf-signature-key-id"),
      sha256: sha256Hex(bytes),
      signature: signed.get("x-drts-pdf-signature"),
    };
    const altered = Buffer.from(bytes);
    altered[10] = altered[10]! ^ 1;

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const verify = (
      publicKeyPem: string | null,
      artifactBytes = bytes,
      manifest = pdfManifest,
    ) => {
      log.mockClear();
      const outcome = runIndependentBankVerifier({
        verifierScriptPath: VERIFIER_SCRIPT_PATH,
        artifactBytes,
        pdfManifest: manifest,
        publicKeyPem,
      });
      const lines = log.mock.calls.map(([line]) => String(line));
      return { outcome, line: lines.at(-1) };
    };
    const message = (key: string, keyId: string, matches: string) =>
      `SR-BANK-003: signature not verified. Supplied public key SHA-256: ${key}. Response key ID: ${keyId}. Content matches its SHA-256: ${matches}.`;
    try {
      const verified = verify(signer.publicPem);
      expect(liveSigningGatePassed(verified.outcome)).toBe(true);
      expect(verified.line).toBeUndefined();
      expect(verified.outcome).toMatchObject({
        publicKeyFingerprint: signer.fingerprint,
        responseKeyId: "offline-pdf",
      });

      // Wrong key: another fingerprint, and the content is intact.
      expect(verify(other.publicPem).line).toBe(
        message(other.fingerprint, "offline-pdf", "yes"),
      );
      // Altered content: the signer's fingerprint. If the hash was rewritten
      // too, the fingerprint is what still rules out a wrong key.
      expect(verify(signer.publicPem, altered).line).toBe(
        message(signer.fingerprint, "offline-pdf", "no"),
      );
      expect(
        verify(signer.publicPem, altered, {
          ...pdfManifest,
          sha256: sha256Hex(altered),
        }).line,
      ).toBe(message(signer.fingerprint, "offline-pdf", "yes"));
      // An unusable key or key ID is named as such, never repeated.
      for (const key of [null, "-----BEGIN PUBLIC KEY-----\nbad\n"])
        expect(verify(key).line).toBe(
          message("none or unreadable", "offline-pdf", "yes"),
        );
      expect(
        verify(signer.publicPem, bytes, {
          ...pdfManifest,
          keyId: "bad id\n::error::forged",
        }).line,
      ).toBe(message(signer.fingerprint, "none or invalid", "not checked"));
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    [undefined, candidateSha, "Missing CANDIDATE_SHA"],
    ["unknown", "unknown", "Invalid CANDIDATE_SHA"],
    [candidateSha, undefined, "Missing x-drts-candidate-sha"],
    [candidateSha, " ", "Missing x-drts-candidate-sha"],
    [candidateSha, "unconfigured", "Mismatch x-drts-candidate-sha"],
    [candidateSha, "b".repeat(40), "Mismatch x-drts-candidate-sha"],
  ] as const)(
    "rejects candidate %s with response SHA %s (%s)",
    async (expected, received, reason) => {
      vi.stubEnv("CANDIDATE_SHA", expected);
      vi.stubEnv("GITHUB_SHA", candidateSha);
      vi.stubEnv("WORKFLOW_SHA", candidateSha);
      const headers = new Headers();
      if (received !== undefined) headers.set("x-drts-candidate-sha", received);
      await expect(
        downloadArtifact(
          statementUrl,
          {},
          fakeFetch(new Response("statement", { headers })),
        ),
      ).rejects.toThrow(reason);
    },
  );
});

describe("SR-LIVE-DOC-RUNNER-001: live-document-runner adapters (test doubles only)", () => {
  describe("sha256Hex", () => {
    it("computes the real SHA-256 digest of the given bytes", () => {
      const digest = sha256Hex(Buffer.from("hello world"));
      expect(digest).toBe(
        "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
      );
      expect(digest).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe("downloadArtifact", () => {
    it("returns bytes and no error code for a 2xx response", async () => {
      const body = Buffer.from("ARTIFACT BYTES");
      const response = new Response(body, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
      const outcome = await downloadArtifact(
        "http://example.invalid/artifact",
        {},
        fakeFetch(response),
      );
      expect(outcome.status).toBe(200);
      expect(outcome.errorCode).toBeNull();
      expect(outcome.bytes?.toString("utf-8")).toBe("ARTIFACT BYTES");
      expect(outcome.contentType).toContain("text/plain");
    });

    it("never returns bytes for a non-2xx response and extracts the platform error code", async () => {
      const response = new Response(
        JSON.stringify({
          ok: false,
          error: { code: "FORBIDDEN", message: "nope" },
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
      const outcome = await downloadArtifact(
        "http://example.invalid/artifact",
        {},
        fakeFetch(response),
      );
      expect(outcome.status).toBe(403);
      expect(outcome.bytes).toBeNull();
      expect(outcome.errorCode).toBe("FORBIDDEN");
    });

    it("tolerates a non-JSON error body without throwing", async () => {
      const response = new Response("plain text failure", { status: 500 });
      const outcome = await downloadArtifact(
        "http://example.invalid/artifact",
        {},
        fakeFetch(response),
      );
      expect(outcome.status).toBe(500);
      expect(outcome.bytes).toBeNull();
      expect(outcome.errorCode).toBeNull();
    });
  });

  describe("runIndependentBankVerifier + liveSigningGatePassed", () => {
    it("distinguishes a missing text manifest from a PDF or a proven digest mismatch", () => {
      const outcome = runIndependentBankVerifier({
        verifierScriptPath: VERIFIER_SCRIPT_PATH,
        artifactBytes: Buffer.from("Statement without a manifest"),
      });
      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain(
        "Missing manifest delimiter in artifact",
      );
      expect(outcome.diagnostic).toBe("INVALID_TEXT_MANIFEST");
      expect(outcome.hashMatch).toBeNull();
      expect(outcome.signatureVerified).toBeNull();
      expect(liveSigningGatePassed(outcome)).toBe(false);
    });

    it("clears the live signing gate for a genuinely SIGNED, untampered artifact with the correct public key", () => {
      const keyPair = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const artifactText = buildArtifactText("STATEMENT PAYLOAD: TWD 1,200", {
        signingConfig: {
          privateKeyPem: keyPair.privateKey,
          keyId: "test-key-1",
        },
      });

      const outcome = runIndependentBankVerifier({
        verifierScriptPath: VERIFIER_SCRIPT_PATH,
        artifactBytes: Buffer.from(artifactText, "utf-8"),
        publicKeyPem: keyPair.publicKey,
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.hashMatch).toBe(true);
      expect(outcome.signatureVerified).toBe(true);
      expect(outcome.signatureStatus).toBe("SIGNED");
      expect(liveSigningGatePassed(outcome)).toBe(true);
    });

    it("rejects a SIGNED manifest without the public key or signature bytes", () => {
      const { publicKey, privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const text = buildArtifactText("OFFLINE STATEMENT", {
        signingConfig: { privateKeyPem: privateKey, keyId: "offline" },
      });
      const noKey = runIndependentBankVerifier({
        verifierScriptPath: VERIFIER_SCRIPT_PATH,
        artifactBytes: Buffer.from(text),
      });
      expect(noKey.stdout).toContain("no public key was supplied");
      expect(noKey.exitCode).toBe(1);
      expect(liveSigningGatePassed(noKey)).toBe(false);

      const noSignature = runIndependentBankVerifier({
        verifierScriptPath: VERIFIER_SCRIPT_PATH,
        artifactBytes: Buffer.from(text.replace(/^Digital Signature.*$/m, "")),
        publicKeyPem: publicKey,
      });
      expect(noSignature.exitCode).toBe(1);
      expect(noSignature.hashMatch).toBe(true);
      expect(noSignature.signatureVerified).toBe(false);
      expect(noSignature.stdout).toContain(
        "OpenSSL Signature Verification: FAILED",
      );
      expect(liveSigningGatePassed(noSignature)).toBe(false);
    });

    it("does not clear the live signing gate for an explicitly UNSIGNED artifact, even though the artifact is itself valid", () => {
      const artifactText = buildArtifactText("STATEMENT PAYLOAD: TWD 1,200", {
        signingConfig: { privateKeyPem: null },
      });

      const outcome = runIndependentBankVerifier({
        verifierScriptPath: VERIFIER_SCRIPT_PATH,
        artifactBytes: Buffer.from(artifactText, "utf-8"),
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.hashMatch).toBe(true);
      expect(outcome.signatureVerified).toBeNull();
      expect(outcome.signatureStatus).toBe("UNSIGNED");
      expect(liveSigningGatePassed(outcome)).toBe(false);
    });

    it("rejects a SIGNED artifact verified against the wrong public key", () => {
      const keyPair = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const otherKeyPair = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const artifactText = buildArtifactText("STATEMENT PAYLOAD: TWD 1,200", {
        signingConfig: {
          privateKeyPem: keyPair.privateKey,
          keyId: "test-key-1",
        },
      });

      const outcome = runIndependentBankVerifier({
        verifierScriptPath: VERIFIER_SCRIPT_PATH,
        artifactBytes: Buffer.from(artifactText, "utf-8"),
        publicKeyPem: otherKeyPair.publicKey,
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.hashMatch).toBe(true);
      expect(outcome.signatureVerified).toBe(false);
      expect(outcome.signatureStatus).toBe("TAMPERED");
      expect(liveSigningGatePassed(outcome)).toBe(false);
    });

    it("rejects a byte-tampered artifact (hash mismatch) even with the correct public key", () => {
      const keyPair = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const artifactText = buildArtifactText("STATEMENT PAYLOAD: TWD 1,200", {
        signingConfig: {
          privateKeyPem: keyPair.privateKey,
          keyId: "test-key-1",
        },
      });
      const tamperedText = artifactText.replace("1,200", "9,999");

      const outcome = runIndependentBankVerifier({
        verifierScriptPath: VERIFIER_SCRIPT_PATH,
        artifactBytes: Buffer.from(tamperedText, "utf-8"),
        publicKeyPem: keyPair.publicKey,
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.hashMatch).toBe(false);
      expect(outcome.signatureStatus).toBe("TAMPERED");
      expect(liveSigningGatePassed(outcome)).toBe(false);
    });
  });

  describe("resolveRuntimeShaBinding", () => {
    it("binds runtimeSha to CANDIDATE_SHA and workflowSha to WORKFLOW_SHA when both are set", () => {
      const binding = resolveRuntimeShaBinding({
        CANDIDATE_SHA: "candidate-sha-value",
        WORKFLOW_SHA: "workflow-sha-value",
        GITHUB_SHA: "github-sha-value",
      } as NodeJS.ProcessEnv);
      expect(binding.runtimeSha).toBe("candidate-sha-value");
      expect(binding.workflowSha).toBe("workflow-sha-value");
    });

    it("falls back to GITHUB_SHA for both fields when CANDIDATE_SHA/WORKFLOW_SHA are absent", () => {
      const binding = resolveRuntimeShaBinding({
        GITHUB_SHA: "github-sha-value",
      } as NodeJS.ProcessEnv);
      expect(binding.runtimeSha).toBe("github-sha-value");
      expect(binding.workflowSha).toBe("github-sha-value");
    });

    it("falls back to 'unknown' when no SHA is available in the environment", () => {
      const binding = resolveRuntimeShaBinding({} as NodeJS.ProcessEnv);
      expect(binding.runtimeSha).toBe("unknown");
      expect(binding.workflowSha).toBe("unknown");
    });
  });

  describe("getGoogleIdToken", () => {
    it("returns injected ID token from environment when matching audience", async () => {
      const { getGoogleIdToken } =
        await import("../../../e2e/system-remediation/sr-live-doc-001/live-document-runner");
      process.env.SR_LIVE_DOC_LIVE_TARGET_ORIGIN = "https://target.local";
      process.env.SR_LIVE_DOC_ID_TOKEN_TARGET = "token123";

      const token = await getGoogleIdToken("https://target.local");
      expect(token).toBe("token123");

      delete process.env.SR_LIVE_DOC_LIVE_TARGET_ORIGIN;
      delete process.env.SR_LIVE_DOC_ID_TOKEN_TARGET;
    });

    it("throws when missing WIF credentials instead of returning null", async () => {
      const { getGoogleIdToken } =
        await import("../../../e2e/system-remediation/sr-live-doc-001/live-document-runner");
      process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/fake.json";

      await expect(getGoogleIdToken("https://missing.local")).rejects.toThrow(
        "Missing injected WIF ID token for audience",
      );

      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    });
  });
});

import {
  validateReportArtifact,
  fetchAndValidateReport,
} from "../../../e2e/system-remediation/sr-live-doc-001/report-validator";
import { recordsToCsv } from "../../../../apps/api/src/common/csv";
import {
  recordsToXlsx,
  recordsToPdf,
} from "../../../../apps/api/src/modules/reporting-filing/report-renderers";

describe("fetchAndValidateReport (R5-A regressions)", () => {
  const jobId = "job-1";
  const validJobDetail = {
    jobId,
    status: "completed",
    format: "csv",
    jobType: "trip_report",
    rows: [{ orderId: "1", amountMinor: 100 }],
  };
  const validCsvBytes = Buffer.from(recordsToCsv(validJobDetail.rows));

  const mockFetch = (
    metadataOverride: any,
    artifactOverride: {
      status?: number;
      bytes?: Buffer;
      headers?: Record<string, string>;
    } = {},
  ) => {
    return async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/artifact")) {
        return {
          status: artifactOverride.status ?? 200,
          headers: {
            get: (k: string) =>
              (artifactOverride.headers || {
                "content-type": "text/csv",
                "x-drts-candidate-sha": "sha123",
              })[k],
          },
          arrayBuffer: async () => artifactOverride.bytes ?? validCsvBytes,
        } as any;
      }
      return {
        status: metadataOverride === "404" ? 404 : 200,
        headers: { get: () => "sha123" },
        json: async () => metadataOverride,
      } as any;
    };
  };

  it("accepts an enveloped production completed job", async () => {
    const fetchFn = mockFetch({ data: validJobDetail });
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        fetchFn,
      ),
    ).resolves.toBeUndefined();
  });

  it("accepts empty and nonempty valid reports", async () => {
    const emptyJob = { ...validJobDetail, rows: [] };
    const emptyCsv = Buffer.from(recordsToCsv([]));
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        mockFetch({ data: emptyJob }, { bytes: emptyCsv }),
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects missing data (missing envelope)", async () => {
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        mockFetch(validJobDetail),
      ),
    ).rejects.toThrow("Missing data in job response envelope");
  });

  it("rejects missing jobId", async () => {
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        mockFetch({ data: { ...validJobDetail, jobId: undefined } }),
      ),
    ).rejects.toThrow("Missing jobId in job detail");
  });

  it("rejects mismatched jobId", async () => {
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        mockFetch({ data: { ...validJobDetail, jobId: "wrong" } }),
      ),
    ).rejects.toThrow("Mismatch jobId");
  });

  it("rejects missing status", async () => {
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        mockFetch({ data: { ...validJobDetail, status: undefined } }),
      ),
    ).rejects.toThrow("Job not completed");
  });

  it("rejects missing rows", async () => {
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        mockFetch({ data: { ...validJobDetail, rows: undefined } }),
      ),
    ).rejects.toThrow("Missing rows in job detail");
  });

  it("rejects wrong SHA", async () => {
    const fetchFn = mockFetch(
      { data: validJobDetail },
      {
        headers: {
          "content-type": "text/csv",
          "x-drts-candidate-sha": "wrong-sha",
        },
      },
    );
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        fetchFn,
      ),
    ).rejects.toThrow("Mismatch x-drts-candidate-sha in artifact response");
  });

  it("rejects wrong MIME mismatch", async () => {
    const fetchFn = mockFetch(
      { data: validJobDetail },
      {
        headers: {
          "content-type": "application/pdf",
          "x-drts-candidate-sha": "sha123",
        },
      },
    );
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        fetchFn,
      ),
    ).rejects.toThrow();
  });

  it("rejects missing MIME", async () => {
    const fetchFn = mockFetch(
      { data: validJobDetail },
      { headers: { "x-drts-candidate-sha": "sha123" } },
    );
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        fetchFn,
      ),
    ).rejects.toThrow("Missing content-type in artifact response");
  });

  it("rejects empty MIME", async () => {
    const fetchFn = mockFetch(
      { data: validJobDetail },
      { headers: { "content-type": "   ", "x-drts-candidate-sha": "sha123" } },
    );
    await expect(
      fetchAndValidateReport(
        `/control-plane-proxy/reports/${jobId}/artifact`,
        "http://origin",
        {},
        "sha123",
        fetchFn,
      ),
    ).rejects.toThrow("Missing content-type in artifact response");
  });
});

describe("validateReportArtifact (R5-B adversarial regressions)", () => {
  const jobId = "job-1";
  const jobType = "trip_report";
  const jobDetail = {
    jobId,
    jobType,
    format: "csv",
    rows: [{ orderId: "order-1", amountMinor: 120000, note: null }],
  };

  describe("PDF validation", () => {
    const pdfJob = { ...jobDetail, format: "pdf" };

    it("accepts real renderer positive", async () => {
      const pdfBuffer = await recordsToPdf(
        pdfJob.rows,
        `${jobType} — ${jobId}`,
      );
      await expect(
        validateReportArtifact(pdfJob, jobId, "application/pdf", pdfBuffer),
      ).resolves.toBeUndefined();
    });

    it("accepts empty-report state", async () => {
      const emptyJob = { ...pdfJob, rows: [] };
      const pdfBuffer = await recordsToPdf([], `${jobType} — ${jobId}`);
      await expect(
        validateReportArtifact(emptyJob, jobId, "application/pdf", pdfBuffer),
      ).resolves.toBeUndefined();
    });

    it("rejects note changes to UNEXPECTED", async () => {
      const wrongRows = [
        { orderId: "order-1", amountMinor: 120000, note: "UNEXPECTED" },
      ];
      const pdfBuffer = await recordsToPdf(wrongRows, `${jobType} — ${jobId}`);
      await expect(
        validateReportArtifact(pdfJob, jobId, "application/pdf", pdfBuffer),
      ).rejects.toThrow();
    });

    it("rejects appended extra rows", async () => {
      const wrongRows = [
        ...pdfJob.rows,
        { orderId: "extra-order", amountMinor: 999, note: "EXTRA" },
      ];
      const pdfBuffer = await recordsToPdf(wrongRows, `${jobType} — ${jobId}`);
      await expect(
        validateReportArtifact(pdfJob, jobId, "application/pdf", pdfBuffer),
      ).rejects.toThrow();
    });

    it("rejects wrong authoritative title", async () => {
      const pdfBuffer = await recordsToPdf(
        pdfJob.rows,
        `wrong_report — ${jobId}`,
      );
      await expect(
        validateReportArtifact(pdfJob, jobId, "application/pdf", pdfBuffer),
      ).rejects.toThrow();
    });

    it("rejects nonempty PDF validated against empty metadata", async () => {
      const emptyJob = { ...pdfJob, rows: [] };
      const pdfBuffer = await recordsToPdf(
        pdfJob.rows,
        `${jobType} — ${jobId}`,
      );
      await expect(
        validateReportArtifact(emptyJob, jobId, "application/pdf", pdfBuffer),
      ).rejects.toThrow();
    });
  });

  describe("XLSX validation", () => {
    const xlsxJob = { ...jobDetail, format: "xlsx" };

    it("accepts real renderer positive", async () => {
      const xlsxBuffer = await recordsToXlsx(xlsxJob.rows);
      await expect(
        validateReportArtifact(
          xlsxJob,
          jobId,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          xlsxBuffer,
        ),
      ).resolves.toBeUndefined();
    });

    it("accepts authentic empty XLSX", async () => {
      const emptyJob = { ...xlsxJob, rows: [] };
      const xlsxBuffer = await recordsToXlsx([]);
      await expect(
        validateReportArtifact(
          emptyJob,
          jobId,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          xlsxBuffer,
        ),
      ).resolves.toBeUndefined();
    });

    it("rejects unexpected additional column content", async () => {
      const xlsxBuffer = await recordsToXlsx(xlsxJob.rows);
      const ExcelJS =
        (await import("exceljs")).default || (await import("exceljs"));
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(xlsxBuffer as any);
      workbook.worksheets[0]!.getRow(2).getCell(4).value = "UNEXPECTED";
      const badBuffer = await workbook.xlsx.writeBuffer();
      await expect(
        validateReportArtifact(
          xlsxJob,
          jobId,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          Buffer.from(badBuffer),
        ),
      ).rejects.toThrow();
    });

    it("rejects shifted or wrong headers", async () => {
      const xlsxBuffer = await recordsToXlsx(xlsxJob.rows);
      const ExcelJS =
        (await import("exceljs")).default || (await import("exceljs"));
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(xlsxBuffer as any);
      const ws = workbook.worksheets[0]!;
      ws.getRow(1).getCell(1).value = "";
      ws.getRow(1).getCell(2).value = "orderId";
      ws.getRow(1).getCell(3).value = "amountMinor";
      ws.getRow(2).getCell(1).value = "";
      ws.getRow(2).getCell(2).value = "order-1";
      ws.getRow(2).getCell(3).value = "WRONG AMOUNT";
      const badBuffer = await workbook.xlsx.writeBuffer();
      await expect(
        validateReportArtifact(
          xlsxJob,
          jobId,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          Buffer.from(badBuffer),
        ),
      ).rejects.toThrow();
    });

    it("rejects metadata rows=[] but one worksheet with ERROR", async () => {
      const emptyJob = { ...xlsxJob, rows: [] };
      const ExcelJS =
        (await import("exceljs")).default || (await import("exceljs"));
      const workbook = new ExcelJS.Workbook();
      const ws = workbook.addWorksheet("Report");
      ws.getCell("A1").value = "ERROR: export unavailable";
      const badBuffer = await workbook.xlsx.writeBuffer();
      await expect(
        validateReportArtifact(
          emptyJob,
          jobId,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          Buffer.from(badBuffer),
        ),
      ).rejects.toThrow();
    });
  });

  describe("CSV validation", () => {
    const csvJob = { ...jobDetail, format: "csv" };

    it("accepts real renderer positive", async () => {
      const csvBuffer = Buffer.from(recordsToCsv(csvJob.rows));
      await expect(
        validateReportArtifact(csvJob, jobId, "text/csv", csvBuffer),
      ).resolves.toBeUndefined();
    });

    it("rejects wrong CSV bytes", async () => {
      const badCsv = "orderId,amountMinor,note\norder-10,91200009,line1";
      await expect(
        validateReportArtifact(csvJob, jobId, "text/csv", Buffer.from(badCsv)),
      ).rejects.toThrow();
    });
  });
});

// Several cases start the workflow's steps as child processes.
describe(
  "DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-3: tenant acceptance session",
  { timeout: 30_000 },
  () => {
    const { tenantId, actorId, role, scope } = TENANT_ACCEPTANCE_IDENTITY;
    const candidateSha = "c".repeat(40);

    const signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keyId = "offline-google-key";
    const serviceAccount = "offline-deployer@example.invalid";

    let root: string;
    let server: Server;
    let apiOrigin: string;
    let requests: string[];
    let assertionCount: number;
    // Rewrites one response after the product code produced it.
    let tamper: (route: string, body: any) => any;

    /** A Google-shaped ID token. Every call returns a different one. */
    function mintAssertion(): string {
      const now = Math.floor(Date.now() / 1000);
      const encode = (value: unknown) =>
        Buffer.from(JSON.stringify(value)).toString("base64url");
      const unsigned = [
        { alg: "RS256", kid: keyId, typ: "JWT" },
        {
          iss: "https://accounts.google.com",
          sub: "100000000000000000001",
          email: serviceAccount,
          email_verified: true,
          aud: apiOrigin,
          iat: now + assertionCount++ - 60,
          exp: now + 300,
        },
      ]
        .map(encode)
        .join(".");
      const signature = sign(
        "RSA-SHA256",
        Buffer.from(unsigned),
        signingKey.privateKey,
      );
      return `${unsigned}.${signature.toString("base64url")}`;
    }

    function registerPrincipal(actors: string[]) {
      vi.stubEnv(
        "WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS",
        JSON.stringify([
          {
            serviceAccountEmail: serviceAccount,
            principalId: "offline-deployer",
            allowedTokenAudiences: [apiOrigin],
            routeScopes: ["POST auth/token"],
            ciTenantActorGrants: actors.map((grantedActor) => ({
              tenantId,
              actorType: role,
              actorId: grantedActor,
            })),
          },
        ]),
      );
    }

    // The controller, Google verifier with its one-use ledger, JWT service, auth
    // guard and wire casing are product code. Only these are stood in for: the
    // database (in-memory repository plus the seeded 0901 row), Google's public
    // keys, and Nest's HTTP routing.
    beforeEach(async () => {
      root = mkdtempSync(join(tmpdir(), "tenant-session-"));
      requests = [];
      assertionCount = 0;
      tamper = (_route, body) => body;
      vi.stubEnv("JWT_SECRET", "offline-jwt-secret");
      vi.stubEnv("JWT_ISSUER", "offline-issuer");
      vi.stubEnv("JWT_AUDIENCE", "offline-audience");
      vi.stubEnv("AUTH_MODE", "explicit");
      vi.stubEnv("DRTS_INTERNAL_KEY", undefined);
      vi.stubEnv("WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED", "true");

      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", (async (input: string, init?: RequestInit) =>
        String(input).startsWith("https://www.googleapis.com/")
          ? Response.json({
              keys: [
                {
                  ...signingKey.publicKey.export({ format: "jwk" }),
                  kid: keyId,
                },
              ],
            })
          : realFetch(input, init)) as FetchLike);

      const seededUser = {
        userId: actorId,
        tenantId,
        email: "admin@acme.example",
        roleCode: role,
        status: "active",
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
      const tenantUsers = {
        findTenantUser: (tenant: string, user: string) =>
          tenant === tenantId && user === actorId ? seededUser : null,
        findTenantUserBySubject: () => null,
      } as never;
      const repository = new IdentityRepository();
      const jwtAuth = new JwtAuthService(repository, tenantUsers);
      const controller = new AuthController(
        jwtAuth,
        tenantUsers,
        {} as never,
        undefined,
        undefined,
        undefined,
        repository,
        undefined,
        new GoogleWorkloadIdentityAdapter(repository),
      );
      const { Reflector } = createRequire(
        join(repoRoot, "apps/api/package.json"),
      )("@nestjs/core") as { Reflector: new () => never };
      const guard = new BootstrapAuthGuard(new Reflector(), jwtAuth);

      server = createServer((req, res) => {
        void (async () => {
          const route = `${req.method} ${req.url}`;
          requests.push(route);
          const body = JSON.parse((await text(req)) || "{}");
          const request: any = {
            headers: req.headers,
            method: req.method,
            originalUrl: req.url,
            url: req.url,
          };
          let status = 200;
          let result: unknown;
          try {
            if (route === "POST /api/auth/token") {
              result = await controller.issueToken(request);
            } else {
              const isSession = route === "GET /api/auth/session";
              const handler = isSession
                ? controller.getAuthSession
                : controller.logout;
              await guard.canActivate({
                switchToHttp: () => ({ getRequest: () => request }),
                getHandler: () => handler,
                getClass: () => AuthController,
              } as never);
              result = isSession
                ? controller.getAuthSession(request.identity)
                : await controller.logout(request.identity, body, request);
            }
          } catch (error) {
            if (!(error instanceof ApiRequestError)) throw error;
            status = error.getStatus();
            result = error.getResponse();
          }
          const wire = tamper(route, deepToSnakeCase(result));
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
        })().catch((error: unknown) => {
          res.writeHead(500).end(String(error));
        });
      });
      await new Promise<void>((ready) =>
        server.listen(0, "127.0.0.1", () => ready()),
      );
      apiOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      registerPrincipal([actorId]);
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise((closed) => server.close(closed));
      rmSync(root, { recursive: true, force: true });
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    const evidenceDir = () => join(root, ".artifacts/live-document-acceptance");
    const evidence = () =>
      JSON.parse(
        readFileSync(join(evidenceDir(), "tenant-session.json"), "utf8"),
      );

    const runStep = (key: string, env: Record<string, string>, cwd?: string) =>
      runWorkflowStep(
        key,
        {
          CANDIDATE_SHA: candidateSha,
          WORKFLOW_SHA: candidateSha,
          SR_LIVE_DOC_LIVE_API_ORIGIN: apiOrigin,
          SR_LIVE_DOC_TENANT_SESSION_EVIDENCE: join(
            evidenceDir(),
            "tenant-session.json",
          ),
          GITHUB_OUTPUT: join(root, "output"),
          ...env,
        },
        cwd,
      );

    const issueStep = (assertion: string, env: Record<string, string> = {}) =>
      runStep("tenant_session", {
        SR_LIVE_DOC_TENANT_SESSION_ASSERTION: assertion,
        ...env,
      });
    const revokeStep = (token: string) =>
      runStep("tenant_session_revoke", { [TENANT_SESSION_ENV_KEY]: token });
    const publishedToken = () =>
      existsSync(join(root, "output"))
        ? readFileSync(join(root, "output"), "utf8").match(/^token=(.+)$/m)?.[1]
        : undefined;
    const issue = (others: string[] = [], assertion = mintAssertion()) =>
      issueTenantSession(apiOrigin, assertion, others);

    it("issues, checks and revokes a session through the workflow steps", async () => {
      const issued = await issueStep(mintAssertion(), {
        SR_LIVE_DOC_ID_TOKEN_API: mintAssertion(),
      });
      expect(issued.stderr).toBe("");
      expect(issued.status).toBe(0);
      const token = publishedToken()!;
      expect(token).toBeTruthy();
      expect(evidence()).toEqual({
        runtimeSha: candidateSha,
        workflowSha: candidateSha,
        ...TENANT_ACCEPTANCE_IDENTITY,
        issued: true,
        verified: true,
        revoked: false,
        errors: [],
      });
      // With it, a live run still lacks the other three sessions.
      expect(
        listMissingLiveInputs({
          [TENANT_SESSION_ENV_KEY]: token,
          SR_LIVE_DOC_LIVE_API_ORIGIN: apiOrigin,
          SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN: apiOrigin,
          SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN: apiOrigin,
          SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH: "/invoice",
          SR_LIVE_DOC_LIVE_PLACARD_PATH: "/placard",
          SR_LIVE_DOC_LIVE_REPORT_PATH: "/report",
        }),
      ).toEqual([
        "SR_LIVE_DOC_LIVE_SESSION_COOKIE",
        "SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER",
        "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
      ]);

      const revoked = await revokeStep(token);
      expect(revoked.stderr).toBe("");
      expect(revoked.status).toBe(0);
      expect(evidence()).toMatchObject({ verified: true, revoked: true });
      await expect(verifyTenantSession(apiOrigin, token)).rejects.toThrow(
        "HTTP 401",
      );
    });

    describe("refuses to continue", () => {
      it("when the identity is not granted to this service account", async () => {
        registerPrincipal(["10000000-0000-0000-0000-000000000902"]);
        const result = await issueStep(mintAssertion());
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          "refused: HTTP 403 (WORKLOAD_CI_TENANT_ACTOR_DENIED)",
        );
        expect(publishedToken()).toBeUndefined();
        expect(evidence()).toMatchObject({ issued: false, verified: false });
      });

      it.each([
        ["no token", {}],
        ["an empty token", { token: "" }],
        ["a token that is not text", { token: 1 }],
        ["a token with a second line", { token: "a.b.c\nforged=1" }],
      ])("when the response has %s", async (_name, body) => {
        tamper = () => body;
        await expect(issue()).rejects.toThrow("returned no usable token");
      });

      it("when another step holds the same Google assertion", async () => {
        const shared = mintAssertion();
        const result = await issueStep(shared, {
          SR_LIVE_DOC_ID_TOKEN_API: shared,
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("that another step also uses");
        expect(requests).toEqual([]);
      });

      it("when the Google assertion was already exchanged", async () => {
        const assertion = mintAssertion();
        await issue([], assertion);
        await expect(issue([], assertion)).rejects.toThrow(
          "refused: HTTP 409 (WORKLOAD_ASSERTION_REPLAYED)",
        );
      });

      it("when there is no Google assertion", async () => {
        await expect(issue([], "")).rejects.toThrow(
          "no usable Google assertion",
        );
        expect(requests).toEqual([]);
      });

      it("when the API origin is neither https nor loopback", async () => {
        const result = await issueStep(mintAssertion(), {
          SR_LIVE_DOC_LIVE_API_ORIGIN: "http://api.example.invalid",
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("must be an https origin");
      });

      it.each<[string, (data: any) => void]>([
        ["active", (data) => (data.active = false)],
        ["realm", ({ identity }) => (identity.realm = "platform")],
        [
          "tenant_id",
          ({ identity }) => (identity.tenant_id = "tenant-demo-001"),
        ],
        ["actor_id", ({ identity }) => (identity.actor_id = "someone-else")],
        [
          `role ${role}`,
          ({ identity }) => (identity.roles = ["tenant_viewer"]),
        ],
        [
          `scope ${scope}`,
          ({ identity }) => (identity.scopes = ["tenant:read"]),
        ],
      ])("when the session has the wrong %s", async (name, change) => {
        const token = await issue();
        await expect(verifyTenantSession(apiOrigin, token)).resolves.toBe(
          undefined,
        );
        tamper = (_route, body) => {
          change(body.data);
          return body;
        };
        await expect(verifyTenantSession(apiOrigin, token)).rejects.toThrow(
          `does not match the registered identity: ${name}.`,
        );
      });
    });

    it("still ends a session that failed its check", async () => {
      tamper = (route, body) => {
        if (route === "GET /api/auth/session" && body.data)
          body.data.identity.scopes = [];
        return body;
      };
      const issued = await issueStep(mintAssertion());
      expect(issued.status).toBe(1);
      expect(issued.stderr).toContain(`identity: scope ${scope}.`);
      const token = publishedToken()!;
      expect((await revokeStep(token)).status).toBe(0);
      expect(evidence()).toMatchObject({
        issued: true,
        verified: false,
        revoked: true,
      });
    });

    it("records a revocation the API does not confirm and exits non-zero", async () => {
      const token = await issue();
      tamper = (route, body) =>
        route === "POST /api/auth/logout" ? { data: { revoked: false } } : body;
      const result = await revokeStep(token);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("revocation was not confirmed: HTTP 200");
      expect(evidence()).toMatchObject({
        revoked: false,
        errors: [expect.stringContaining("revocation was not confirmed")],
      });
    });

    it("rejects a revoked session that the API still accepts", async () => {
      const session = Response.json({ data: { active: true } });
      const logout = Response.json({ data: { revoked: true } });
      const fetchImpl = (async (url: string) =>
        url.endsWith("/logout") ? logout : session) as FetchLike;
      await expect(
        revokeTenantSession(apiOrigin, "a.b.c", fetchImpl),
      ).rejects.toThrow("not refused after revocation: HTTP 200");
    });

    describe("run status and artifacts", () => {
      const recordStep = (env: Record<string, string>) =>
        runStep(
          "Record run status",
          {
            INSTALL_OUTCOME: "success",
            HARNESS_OUTCOME: "success",
            GATE_OUTCOME: "success",
            SHARED_DEV_ROUNDTRIP_ENABLED: "false",
            ...env,
          },
          root,
        );
      const writeArtifact = (name: string, content: string) => {
        mkdirSync(evidenceDir(), { recursive: true });
        writeFileSync(join(evidenceDir(), name), content);
      };

      it("keeps the session out of the step logs and every uploaded file", async () => {
        const assertion = mintAssertion();
        const issued = await issueStep(assertion);
        const issuedToken = publishedToken()!;
        const revoked = await revokeStep(issuedToken);
        // GitHub consumes the add-mask line. It is the only one with the token,
        // and it comes first.
        const log =
          issued.stdout + issued.stderr + revoked.stdout + revoked.stderr;
        expect(log.startsWith(`::add-mask::${issuedToken}\n`)).toBe(true);
        expect(log.split(issuedToken)).toHaveLength(2);
        expect(log).not.toContain(assertion);
        expect(
          readFileSync(join(evidenceDir(), "tenant-session.json"), "utf8"),
        ).not.toContain(issuedToken);

        // Not shaped like a JWT, so only the redaction list can remove it.
        const token = "opaque-session.value_0123456789";
        const leak = `cookie: drts_tenant_session=${token}\n::add-mask::${token}`;
        writeArtifact("execution-log.txt", leak);
        for (const name of [
          "evidence-runner-record.json",
          "shared-dev-artifact-roundtrip.json",
          "tenant-session.json",
          "bank-login.json",
        ])
          writeArtifact(name, JSON.stringify({ note: token }));
        writeArtifact(
          "test-report.json",
          JSON.stringify({ failureMessages: [leak], success: true }),
        );
        const secondTenantDir = join(
          root,
          ".artifacts/shared-dev-second-tenant",
        );
        mkdirSync(secondTenantDir, { recursive: true });
        for (const name of ["receipt.json", "cleanup.json"])
          writeFileSync(
            join(secondTenantDir, name),
            JSON.stringify({ note: token }),
          );
        const result = await recordStep({
          [TENANT_SESSION_ENV_KEY]: token,
          TENANT_SESSION_OUTCOME: "success",
          TENANT_SESSION_REVOKE_OUTCOME: "success",
        });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);

        const uploaded = String(
          step("Upload execution log, test report, evidence, and run status")
            .with!.path,
        )
          .trim()
          .split("\n")
          .map((entry) => entry.trim());
        const evidenceUploaded = uploaded
          .filter((entry) =>
            entry.startsWith(".artifacts/live-document-acceptance/"),
          )
          .map((entry) => entry.split("/").pop()!);
        expect(readdirSync(evidenceDir()).sort()).toEqual(
          [...evidenceUploaded].sort(),
        );
        for (const relPath of uploaded) {
          expect(
            readFileSync(join(root, relPath), "utf8"),
            relPath,
          ).not.toContain(token);
        }
        const report = JSON.parse(
          readFileSync(join(evidenceDir(), "test-report.json"), "utf8"),
        );
        expect(report.success).toBe(true);
      });

      it.each([
        ["skipped", "skipped", "passed"],
        ["success", "success", "passed"],
        ["success", "failure", "failed"],
        ["success", "skipped", "failed"],
        ["failure", "success", "failed"],
      ])(
        "session %s and revocation %s give run status %s",
        async (session, revocation, expected) => {
          writeArtifact("test-report.json", "{}");
          await recordStep({
            TENANT_SESSION_OUTCOME: session,
            TENANT_SESSION_REVOKE_OUTCOME: revocation,
          });
          expect(
            JSON.parse(
              readFileSync(join(evidenceDir(), "run-status.json"), "utf8"),
            ),
          ).toMatchObject({
            status: expected,
            tenant_session_outcome: session,
            tenant_session_revoke_outcome: revocation,
          });
        },
      );
    });

    it("never substitutes the tenant session for a session it cannot issue", () => {
      const supplied = {
        SR_LIVE_DOC_LIVE_SESSION_COOKIE: "bank_finance:acme.sig",
        SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER: "viewer:acme.sig",
        SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT: "a.b.c",
      };
      const sessions = (env: NodeJS.ProcessEnv) =>
        listMissingLiveInputs(env).filter((name) => name.includes("SESSION"));
      expect(sessions(supplied)).toEqual([TENANT_SESSION_ENV_KEY]);
      for (const absent of Object.keys(supplied))
        expect(
          sessions({
            ...supplied,
            [TENANT_SESSION_ENV_KEY]: "a.b.c",
            [absent]: " ",
          }),
        ).toEqual([absent]);
    });

    it("wires the session into the workflow without a stored tenant cookie", () => {
      expect(workflowText).not.toMatch(/SESSION_COOKIE_TENANT\b/);
      const crossTenant = "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT";
      expect(workflowText).not.toContain(`secrets.${crossTenant}`);
      expect(acceptance.env).not.toHaveProperty(crossTenant);

      const mint = step("id_token_tenant_session");
      const session = step("tenant_session");
      // Runner validation has no live_api_origin, so it never exchanges.
      for (const { if: condition } of [mint, session])
        expect(condition).toBe(
          "${{ github.event.inputs.live_api_origin != '' }}",
        );
      expect(mint.with).toMatchObject({
        token_format: "id_token",
        id_token_audience: "${{ github.event.inputs.live_api_origin }}",
        create_credentials_file: false,
        export_environment_variables: false,
      });
      // The exchange assertion reaches the issue step and nothing else.
      expect(
        workflowText.match(/steps\.id_token_tenant_session\./g),
      ).toHaveLength(1);
      expect(session.env).toEqual({
        SR_LIVE_DOC_TENANT_SESSION_ASSERTION:
          "${{ steps.id_token_tenant_session.outputs.id_token }}",
      });
      expect(step("tenant_session_revoke").if).toBe(
        "${{ always() && steps.tenant_session.outputs.token != '' }}",
      );
      const order = [
        "id_token_api",
        "install",
        "id_token_tenant_session",
        "tenant_session",
        "harness",
        "shared_dev_roundtrip",
        "tenant_session_revoke",
        "Record run status",
      ].map(stepIndex);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(order[0]).toBeGreaterThan(-1);
    });
  },
);

describe("SR-LIVE-DOC-001-DEV-4: placard and report rejection checks", () => {
  const candidateSha = "d".repeat(40);
  const apiOrigin = "https://api.example.invalid";
  const tenantConsoleOrigin = "https://tenant.example.invalid";
  const reportJobId = "JOB-REPORT-001";
  const reportPath = `/control-plane-proxy/reports/${reportJobId}/artifact`;
  const validPlacardUrl =
    `${apiOrigin}/api/downloads/placard/placard-ver-001` +
    "?signed_at=2026-12-24T00%3A00%3A00.000Z" +
    "&expires_at=2026-12-24T00%3A15%3A00.000Z" +
    "&key_id=phase1-controlled-download-key-v1" +
    "&manifest_hash=" +
    "1".repeat(64) +
    "&sig=" +
    "a".repeat(64) +
    "&sig_v=1";
  const tenantSession = "tenant-header.tenant-payload.tenant-sig";
  const crossTenantSession = "cross-header.cross-payload.cross-sig";
  const apiIdToken = "google-api-id-token";
  const tenantIdToken = "google-tenant-id-token";

  function makeJsonResponse(
    status: number,
    body: unknown,
    sha: string | null = candidateSha,
    extraHeaders: Record<string, string> = {},
  ) {
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    });
    if (sha !== null) {
      headers.set("x-drts-candidate-sha", sha);
    }
    return new Response(JSON.stringify(body), { status, headers });
  }

  function makeDefaultMockFetch(
    override?: (url: string, init?: RequestInit) => Response | undefined,
  ) {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, headers });
      const custom = override?.(url, init);
      if (custom) {
        return custom;
      }
      if (url.includes("/control-plane-proxy/tenant/reports/")) {
        const cookie = headers.get("cookie") ?? "";
        if (!cookie) {
          return makeJsonResponse(401, { error: "AUTHENTICATION_REQUIRED" });
        }
        return makeJsonResponse(403, {
          ok: false,
          error: {
            code: "REPORT_JOB_TENANT_SCOPE_FORBIDDEN",
            message:
              "The requested report job is not available for this tenant scope.",
          },
        });
      }
      if (url.endsWith("/api/platform-admin/placards")) {
        return makeJsonResponse(403, {
          ok: false,
          error: {
            code: "AUTH_REALM_DENIED",
            message: "Bootstrap identity realm is not allowed for this route.",
          },
        });
      }
      if (url.includes("/api/downloads/placard/")) {
        return makeJsonResponse(403, {
          ok: false,
          error: {
            code: "CONTROLLED_DOWNLOAD_SIGNATURE_INVALID",
            message: "This link could not be verified.",
          },
        });
      }
      throw new Error(`Unexpected mock request: ${url}`);
    }) as FetchLike;
    return { fetchImpl, calls };
  }

  describe("extractReportJobId", () => {
    it("extracts jobId from proxy and api report artifact paths", () => {
      expect(
        extractReportJobId("/control-plane-proxy/reports/JOB-1/artifact"),
      ).toBe("JOB-1");
      expect(extractReportJobId("/api/reports/JOB-2/artifact?x=1")).toBe(
        "JOB-2",
      );
    });

    it("throws on missing or invalid report artifact paths", () => {
      expect(() => extractReportJobId("")).toThrow(/jobId/i);
      expect(() => extractReportJobId("/control-plane-proxy/reports/")).toThrow(
        /jobId/i,
      );
      expect(() =>
        extractReportJobId("/control-plane-proxy/reports/JOB-1"),
      ).toThrow(/jobId/i);
    });
  });

  describe("buildDirectApiSessionHeaders", () => {
    it("keeps tenant token in authorization and Google ID token in x-serverless-authorization", () => {
      const headers = buildDirectApiSessionHeaders(tenantSession, apiIdToken);
      expect(headers).toEqual({
        authorization: `Bearer ${tenantSession}`,
        "x-serverless-authorization": `Bearer ${apiIdToken}`,
      });
    });

    it("omits x-serverless-authorization when apiIdToken is absent", () => {
      expect(buildDirectApiSessionHeaders(tenantSession, null)).toEqual({
        authorization: `Bearer ${tenantSession}`,
      });
      expect(buildDirectApiSessionHeaders(tenantSession, undefined)).toEqual({
        authorization: `Bearer ${tenantSession}`,
      });
    });

    it("throws when tenant session is missing or blank", () => {
      expect(() => buildDirectApiSessionHeaders(undefined, apiIdToken)).toThrow(
        TENANT_SESSION_ENV_KEY,
      );
      expect(() => buildDirectApiSessionHeaders("   ", apiIdToken)).toThrow(
        TENANT_SESSION_ENV_KEY,
      );
    });
  });

  describe("tamperPlacardDownloadSubjectId", () => {
    it("changes only the placard subjectId path segment and keeps all query parameters verbatim", () => {
      const tampered = tamperPlacardDownloadSubjectId(validPlacardUrl);
      const originalParsed = new URL(validPlacardUrl);
      const tamperedParsed = new URL(tampered);

      expect(tamperedParsed.origin).toBe(originalParsed.origin);
      expect(tamperedParsed.pathname).toBe(
        "/api/downloads/placard/placard-ver-001-other",
      );
      expect(tamperedParsed.search).toBe(originalParsed.search);
    });

    it("supports an explicit replacement subjectId and rejects invalid URLs or identical replacements", () => {
      const tampered = tamperPlacardDownloadSubjectId(
        validPlacardUrl,
        "placard-ver-002",
      );
      expect(new URL(tampered).pathname).toBe(
        "/api/downloads/placard/placard-ver-002",
      );
      expect(() =>
        tamperPlacardDownloadSubjectId(
          `${apiOrigin}/api/downloads/tenant-invoice/inv-1?sig=${"a".repeat(64)}`,
        ),
      ).toThrow(/placard/i);
      expect(() =>
        tamperPlacardDownloadSubjectId(validPlacardUrl, "placard-ver-001"),
      ).toThrow(/different/i);
    });
  });

  describe("tamperPlacardDownloadSignature", () => {
    it("changes only the sig query parameter while keeping pathname and all other parameters identical", () => {
      const tampered = tamperPlacardDownloadSignature(validPlacardUrl);
      const originalParsed = new URL(validPlacardUrl);
      const tamperedParsed = new URL(tampered);

      expect(tamperedParsed.origin).toBe(originalParsed.origin);
      expect(tamperedParsed.pathname).toBe(originalParsed.pathname);
      expect(tamperedParsed.searchParams.get("sig")).not.toBe(
        originalParsed.searchParams.get("sig"),
      );
      expect(tamperedParsed.searchParams.get("sig")!.length).toBe(
        originalParsed.searchParams.get("sig")!.length,
      );

      for (const [key, value] of originalParsed.searchParams.entries()) {
        if (key === "sig") continue;
        expect(tamperedParsed.searchParams.get(key)).toBe(value);
      }
    });

    it("throws when sig is missing or blank", () => {
      expect(() =>
        tamperPlacardDownloadSignature(
          `${apiOrigin}/api/downloads/placard/placard-ver-001?sig_v=1`,
        ),
      ).toThrow(/sig/i);
      expect(() =>
        tamperPlacardDownloadSignature(
          `${apiOrigin}/api/downloads/placard/placard-ver-001?sig=   `,
        ),
      ).toThrow(/sig/i);
    });
  });

  describe("assertRejectedResponse", () => {
    it("accepts a 403 API envelope with matching error code and candidate SHA", async () => {
      const outcome = await assertRejectedResponse({
        label: "tenant report denial",
        url: `${tenantConsoleOrigin}/control-plane-proxy/tenant/reports/${reportJobId}/artifact`,
        expectedStatus: 403,
        expectedErrorCode: "REPORT_JOB_TENANT_SCOPE_FORBIDDEN",
        expectedCandidateSha: candidateSha,
        fetchImpl: fakeFetch(
          makeJsonResponse(403, {
            ok: false,
            error: {
              code: "REPORT_JOB_TENANT_SCOPE_FORBIDDEN",
              message: "denied",
            },
          }),
        ),
      });
      expect(outcome.status).toBe(403);
      expect(outcome.errorCode).toBe("REPORT_JOB_TENANT_SCOPE_FORBIDDEN");
      expect(outcome.candidateSha).toBe(candidateSha);
    });

    it("accepts a 401 BFF response with flat error code and no file content", async () => {
      const outcome = await assertRejectedResponse({
        label: "unauthenticated report denial",
        url: `${tenantConsoleOrigin}/control-plane-proxy/tenant/reports/${reportJobId}/artifact`,
        expectedStatus: 401,
        expectedCandidateSha: candidateSha,
        fetchImpl: fakeFetch(
          makeJsonResponse(401, { error: "AUTHENTICATION_REQUIRED" }),
        ),
      });
      expect(outcome.status).toBe(401);
      expect(outcome.errorCode).toBe("AUTHENTICATION_REQUIRED");
    });

    it("fails when the endpoint returns 200 even with matching candidate SHA", async () => {
      await expect(
        assertRejectedResponse({
          label: "report 200 leak",
          url: `${tenantConsoleOrigin}/control-plane-proxy/tenant/reports/${reportJobId}/artifact`,
          expectedStatus: 403,
          expectedErrorCode: "REPORT_JOB_TENANT_SCOPE_FORBIDDEN",
          expectedCandidateSha: candidateSha,
          fetchImpl: fakeFetch(
            makeJsonResponse(200, { ok: true, data: { rows: [] } }),
          ),
        }),
      ).rejects.toThrow(/expected status 403.*got 200/i);
    });

    it.each(["FORBIDDEN", "AUTH_SCOPE_DENIED", "CONTROLLED_DOWNLOAD_EXPIRED"])(
      "fails when error code mismatches (%s)",
      async (actualCode) => {
        await expect(
          assertRejectedResponse({
            label: "wrong error code",
            url: `${apiOrigin}/api/platform-admin/placards`,
            expectedStatus: 403,
            expectedErrorCode: "AUTH_REALM_DENIED",
            expectedCandidateSha: candidateSha,
            fetchImpl: fakeFetch(
              makeJsonResponse(403, {
                ok: false,
                error: { code: actualCode, message: "denied" },
              }),
            ),
          }),
        ).rejects.toThrow(/AUTH_REALM_DENIED/);
      },
    );

    it.each([
      [
        "CSV content-type",
        () =>
          new Response("id,title\n1,secret\n", {
            status: 401,
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "x-drts-candidate-sha": candidateSha,
            },
          }),
      ],
      [
        "PDF content-type",
        () =>
          new Response(Buffer.from("%PDF-1.4\nsecret"), {
            status: 403,
            headers: {
              "content-type": "application/pdf",
              "x-drts-candidate-sha": candidateSha,
            },
          }),
      ],
      [
        "PDF magic disguised as JSON",
        () =>
          new Response(Buffer.from("%PDF-1.4\nsecret"), {
            status: 401,
            headers: {
              "content-type": "application/json",
              "x-drts-candidate-sha": candidateSha,
            },
          }),
      ],
      [
        "ZIP/XLSX magic disguised as JSON",
        () =>
          new Response(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]), {
            status: 403,
            headers: {
              "content-type": "application/json",
              "x-drts-candidate-sha": candidateSha,
            },
          }),
      ],
      [
        "attachment content-disposition",
        () =>
          makeJsonResponse(
            403,
            {
              ok: false,
              error: { code: "REPORT_JOB_TENANT_SCOPE_FORBIDDEN" },
            },
            candidateSha,
            { "content-disposition": 'attachment; filename="report.csv"' },
          ),
      ],
      [
        "JSON data payload",
        () =>
          makeJsonResponse(403, {
            ok: false,
            error: { code: "REPORT_JOB_TENANT_SCOPE_FORBIDDEN" },
            data: { rows: [{ id: 1 }] },
          }),
      ],
      [
        "JSON rows payload",
        () =>
          makeJsonResponse(401, {
            error: "AUTHENTICATION_REQUIRED",
            rows: [{ id: 1 }],
          }),
      ],
      [
        "JSON items payload",
        () =>
          makeJsonResponse(403, {
            ok: false,
            error: { code: "AUTH_REALM_DENIED" },
            items: [{ placardVersionId: "p-1" }],
          }),
      ],
      [
        "JSON content payload",
        () =>
          makeJsonResponse(401, {
            error: "AUTHENTICATION_REQUIRED",
            content: "secret",
          }),
      ],
      [
        "JSON bytes payload",
        () =>
          makeJsonResponse(403, {
            ok: false,
            error: { code: "CONTROLLED_DOWNLOAD_SIGNATURE_INVALID" },
            bytes: "JVBERi0xLjQ=",
          }),
      ],
    ])("fails when file content is returned (%s)", async (_caseName, build) => {
      const response = build();
      await expect(
        assertRejectedResponse({
          label: "file leak check",
          url: `${tenantConsoleOrigin}/control-plane-proxy/tenant/reports/${reportJobId}/artifact`,
          expectedStatus: response.status,
          ...(response.status === 403
            ? { expectedErrorCode: "REPORT_JOB_TENANT_SCOPE_FORBIDDEN" }
            : {}),
          expectedCandidateSha: candidateSha,
          fetchImpl: fakeFetch(response),
        }),
      ).rejects.toThrow();
    });

    it("fails when x-drts-candidate-sha is missing or mismatched", async () => {
      await expect(
        assertRejectedResponse({
          label: "missing sha",
          url: `${apiOrigin}/api/platform-admin/placards`,
          expectedStatus: 403,
          expectedErrorCode: "AUTH_REALM_DENIED",
          expectedCandidateSha: candidateSha,
          fetchImpl: fakeFetch(
            makeJsonResponse(
              403,
              { ok: false, error: { code: "AUTH_REALM_DENIED" } },
              null,
            ),
          ),
        }),
      ).rejects.toThrow(/x-drts-candidate-sha/i);

      await expect(
        assertRejectedResponse({
          label: "mismatched sha",
          url: `${apiOrigin}/api/platform-admin/placards`,
          expectedStatus: 403,
          expectedErrorCode: "AUTH_REALM_DENIED",
          expectedCandidateSha: candidateSha,
          fetchImpl: fakeFetch(
            makeJsonResponse(
              403,
              { ok: false, error: { code: "AUTH_REALM_DENIED" } },
              "e".repeat(40),
            ),
          ),
        }),
      ).rejects.toThrow(/x-drts-candidate-sha/i);
    });
  });

  describe("verifyPlacardAndReportRejections", () => {
    it("executes all 6 rejection checks with exact URLs and separated headers", async () => {
      const { fetchImpl, calls } = makeDefaultMockFetch();
      const placardDownloadHeaders = buildControlledDownloadHeaders(apiIdToken);

      const results = await verifyPlacardAndReportRejections({
        apiOrigin,
        tenantConsoleOrigin,
        reportPath,
        validPlacardDownloadUrl: validPlacardUrl,
        placardDownloadHeaders,
        tenantSession,
        crossTenantSession,
        apiIdToken,
        tenantIdToken,
        candidateSha,
        fetchImpl,
      });

      expect(Object.keys(results).sort()).toEqual([
        "placardListTenantRealmDenied",
        "placardTamperedSignature",
        "placardTamperedSubjectId",
        "reportCrossTenant",
        "reportTenant",
        "reportUnauthenticated",
      ]);
      expect(calls).toHaveLength(6);

      const expectedReportUrl = `${tenantConsoleOrigin}/control-plane-proxy/tenant/reports/${reportJobId}/artifact`;
      expect(calls[0]!.url).toBe(expectedReportUrl);
      expect(calls[0]!.headers.get("cookie")).toBe(
        `drts_tenant_session=${tenantSession}`,
      );
      expect(calls[0]!.headers.get("authorization")).toBe(
        `Bearer ${tenantIdToken}`,
      );

      expect(calls[1]!.url).toBe(expectedReportUrl);
      expect(calls[1]!.headers.get("cookie")).toBe(
        `drts_tenant_session=${crossTenantSession}`,
      );
      expect(calls[1]!.headers.get("authorization")).toBe(
        `Bearer ${tenantIdToken}`,
      );

      expect(calls[2]!.url).toBe(expectedReportUrl);
      expect(calls[2]!.headers.get("cookie")).toBeNull();
      expect(calls[2]!.headers.get("authorization")).toBe(
        `Bearer ${tenantIdToken}`,
      );

      expect(calls[3]!.url).toBe(`${apiOrigin}/api/platform-admin/placards`);
      expect(calls[3]!.headers.get("authorization")).toBe(
        `Bearer ${tenantSession}`,
      );
      expect(calls[3]!.headers.get("x-serverless-authorization")).toBe(
        `Bearer ${apiIdToken}`,
      );

      const originalPlacard = new URL(validPlacardUrl);
      const tamperedSubject = new URL(calls[4]!.url);
      expect(tamperedSubject.pathname).toBe(
        "/api/downloads/placard/placard-ver-001-other",
      );
      expect(tamperedSubject.search).toBe(originalPlacard.search);
      expect(calls[4]!.headers.get("authorization")).toBeNull();
      expect(calls[4]!.headers.get("x-serverless-authorization")).toBe(
        `Bearer ${apiIdToken}`,
      );

      const tamperedSig = new URL(calls[5]!.url);
      expect(tamperedSig.pathname).toBe(originalPlacard.pathname);
      expect(tamperedSig.searchParams.get("sig")).not.toBe(
        originalPlacard.searchParams.get("sig"),
      );
      expect(calls[5]!.headers.get("authorization")).toBeNull();
      expect(calls[5]!.headers.get("x-serverless-authorization")).toBe(
        `Bearer ${apiIdToken}`,
      );
    });

    it("defaults tampered placard download checks to buildControlledDownloadHeaders(apiIdToken)", async () => {
      const { fetchImpl, calls } = makeDefaultMockFetch();

      await verifyPlacardAndReportRejections({
        apiOrigin,
        tenantConsoleOrigin,
        reportPath,
        validPlacardDownloadUrl: validPlacardUrl,
        tenantSession,
        crossTenantSession,
        apiIdToken,
        tenantIdToken,
        candidateSha,
        fetchImpl,
      });

      expect(calls).toHaveLength(6);
      for (const idx of [4, 5]) {
        expect(calls[idx]!.headers.get("authorization")).toBeNull();
        expect(calls[idx]!.headers.get("x-serverless-authorization")).toBe(
          `Bearer ${apiIdToken}`,
        );
      }
    });

    it.each([
      ["tenantSession", { tenantSession: undefined }, TENANT_SESSION_ENV_KEY],
      ["blank tenantSession", { tenantSession: "  " }, TENANT_SESSION_ENV_KEY],
      [
        "crossTenantSession",
        { crossTenantSession: undefined },
        "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
      ],
      [
        "tenantConsoleOrigin",
        { tenantConsoleOrigin: "" },
        "SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN",
      ],
    ])(
      "fails instead of skipping when %s is missing",
      async (_label, patch, expectedKey) => {
        const { fetchImpl, calls } = makeDefaultMockFetch();
        await expect(
          verifyPlacardAndReportRejections({
            apiOrigin,
            tenantConsoleOrigin,
            reportPath,
            validPlacardDownloadUrl: validPlacardUrl,
            placardDownloadHeaders: { authorization: `Bearer ${apiIdToken}` },
            tenantSession,
            crossTenantSession,
            apiIdToken,
            tenantIdToken,
            candidateSha,
            fetchImpl,
            ...patch,
          }),
        ).rejects.toThrow(expectedKey);
        expect(calls).toHaveLength(0);
      },
    );

    it.each([
      [
        "tenant report returns 200",
        (url: string, init?: RequestInit) =>
          url.includes("/control-plane-proxy/tenant/reports/") &&
          new Headers(init?.headers).get("cookie") ===
            `drts_tenant_session=${tenantSession}`
            ? new Response("col1,col2\n1,2\n", {
                status: 200,
                headers: {
                  "content-type": "text/csv",
                  "x-drts-candidate-sha": candidateSha,
                },
              })
            : undefined,
      ],
      [
        "cross-tenant report returns wrong error code",
        (url: string, init?: RequestInit) =>
          url.includes("/control-plane-proxy/tenant/reports/") &&
          new Headers(init?.headers).get("cookie") ===
            `drts_tenant_session=${crossTenantSession}`
            ? makeJsonResponse(403, {
                ok: false,
                error: { code: "FORBIDDEN" },
              })
            : undefined,
      ],
      [
        "unauthenticated report returns file content with 401",
        (url: string, init?: RequestInit) =>
          url.includes("/control-plane-proxy/tenant/reports/") &&
          !new Headers(init?.headers).get("cookie")
            ? new Response("secret,csv\n1,2\n", {
                status: 401,
                headers: {
                  "content-type": "text/csv",
                  "x-drts-candidate-sha": candidateSha,
                },
              })
            : undefined,
      ],
      [
        "direct placard list returns 200",
        (url: string) =>
          url.endsWith("/api/platform-admin/placards")
            ? makeJsonResponse(200, { data: { items: [] } })
            : undefined,
      ],
      [
        "tampered subjectId returns wrong SHA",
        (url: string) =>
          url.includes("/placard-ver-001-other")
            ? makeJsonResponse(
                403,
                {
                  ok: false,
                  error: { code: "CONTROLLED_DOWNLOAD_SIGNATURE_INVALID" },
                },
                "f".repeat(40),
              )
            : undefined,
      ],
      [
        "tampered sig returns wrong error code",
        (url: string) =>
          url.includes("/api/downloads/placard/placard-ver-001?") &&
          url !== validPlacardUrl
            ? makeJsonResponse(403, {
                ok: false,
                error: { code: "CONTROLLED_DOWNLOAD_EXPIRED" },
              })
            : undefined,
      ],
    ])("fails when %s", async (_name, override) => {
      const { fetchImpl } = makeDefaultMockFetch(override);
      await expect(
        verifyPlacardAndReportRejections({
          apiOrigin,
          tenantConsoleOrigin,
          reportPath,
          validPlacardDownloadUrl: validPlacardUrl,
          placardDownloadHeaders: buildControlledDownloadHeaders(apiIdToken),
          tenantSession,
          crossTenantSession,
          apiIdToken,
          tenantIdToken,
          candidateSha,
          fetchImpl,
        }),
      ).rejects.toThrow();
    });
  });
});

describe(
  "SR-LIVE-DOC-001-DEV-5: bank login source",
  { timeout: 30_000 },
  () => {
    const candidateSha = "d".repeat(40);
    const idToken = "offline-google.id-token.value";
    const bankCode = "acme";
    const roles = Object.keys(BANK_LOGIN_ROLES);

    let bankLogin: (request: NextRequest) => Promise<Response>;
    let root: string;
    let server: Server;
    let origin: string;
    let requests: { route: string; authorization?: string; body: any }[];
    // Changes a request before the console's login sees it, or its answer.
    let rewrite: (body: any) => any;
    let answer: (headers: Headers) => void;

    // The route imports "@/lib/session". In this repo-root run "@" is the tenant
    // console, so load the route with the bank console's own path settings.
    beforeAll(async () => {
      const bankConsole = join(repoRoot, "apps/bank-console-web");
      vi.stubEnv("TSX_TSCONFIG_PATH", join(bankConsole, "tsconfig.json"));
      const { require: requireTs } = await import("tsx/cjs/api");
      bankLogin = requireTs(
        join(bankConsole, "app/api/auth/login/route.ts"),
        import.meta.url,
      ).POST;
      vi.unstubAllEnvs();
    });

    // The login route and its session signing are product code. Only Next's own
    // server, and the version header it adds, are stood in for.
    beforeEach(async () => {
      root = mkdtempSync(join(tmpdir(), "bank-login-"));
      requests = [];
      rewrite = (body) => body;
      answer = () => {};
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("DRTS_ENV", "development");
      vi.stubEnv("BANK_CONSOLE_DEMO_LOGIN", "true");
      vi.stubEnv("BANK_SESSION_SECRET", randomBytes(32).toString("hex"));
      server = createServer((req, res) => {
        void (async () => {
          const body = JSON.parse((await text(req)) || "{}");
          const { authorization } = req.headers;
          requests.push({
            route: `${req.method} ${req.url}`,
            ...(authorization ? { authorization } : {}),
            body,
          });
          const response = await bankLogin(
            new NextRequest(`${origin}${req.url}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(rewrite(body)),
            }),
          );
          response.headers.set("x-drts-candidate-sha", candidateSha);
          answer(response.headers);
          res.writeHead(response.status, [
            ...[...response.headers]
              .filter(([name]) => name !== "set-cookie")
              .flat(),
            ...response.headers
              .getSetCookie()
              .flatMap((cookie) => ["set-cookie", cookie]),
          ]);
          res.end(Buffer.from(await response.arrayBuffer()));
        })().catch((error: unknown) => {
          res.writeHead(500).end(String(error));
        });
      });
      await new Promise<void>((ready) =>
        server.listen(0, "127.0.0.1", () => ready()),
      );
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise((closed) => server.close(closed));
      rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    const evidenceDir = () => join(root, ".artifacts/live-document-acceptance");
    const evidenceText = () =>
      readFileSync(join(evidenceDir(), "bank-login.json"), "utf8");
    const outputs = () =>
      existsSync(join(root, "output"))
        ? Object.fromEntries(
            readFileSync(join(root, "output"), "utf8")
              .trimEnd()
              .split("\n")
              .map((line) => line.split(/=(.*)/s).slice(0, 2)),
          )
        : {};
    const signIn = (env: Record<string, string> = {}) =>
      runWorkflowStep("bank_login", {
        CANDIDATE_SHA: candidateSha,
        WORKFLOW_SHA: candidateSha,
        SR_LIVE_DOC_LIVE_TARGET_ORIGIN: origin,
        SR_LIVE_DOC_LIVE_BANK_CODE: bankCode,
        SR_LIVE_DOC_ID_TOKEN_TARGET: idToken,
        SR_LIVE_DOC_BANK_LOGIN_SOURCE: "shared_dev_demo_login",
        SR_LIVE_DOC_BANK_LOGIN_EVIDENCE: join(evidenceDir(), "bank-login.json"),
        GITHUB_OUTPUT: join(root, "output"),
        ...env,
      });

    /** The value a step's `env` gives a key, by GitHub's own operator rules. */
    function resolveStepEnv(
      stepKey: string,
      name: string,
      source: string,
      secrets: Record<string, string>,
      bankLoginOutputs: Record<string, string>,
    ) {
      const read: string[] = [];
      const expression =
        step(stepKey).env![name]!.match(/^\$\{\{ (.+) \}\}$/)![1]!;
      const value = new Function(
        "github",
        "secrets",
        "steps",
        `return ${expression};`,
      )(
        { event: { inputs: { bank_login_source: source } } },
        new Proxy(secrets, {
          get: (target, key: string) => {
            read.push(key);
            return target[key] ?? "";
          },
        }),
        { bank_login: { outputs: bankLoginOutputs } },
      ) as string | undefined;
      return { value: value ?? "", read };
    }

    it("signs in once per role through the console's own login", async () => {
      const result = await signIn();
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(requests).toEqual(
        roles.map((role) => ({
          route: "POST /api/auth/login",
          authorization: `Bearer ${idToken}`,
          body: { bank: bankCode, role },
        })),
      );
      // The console accepts what was published, and only bank_finance exports.
      const published = outputs();
      expect(Object.keys(published)).toEqual(roles);
      for (const role of roles) {
        const cookie = decodeURIComponent(published[role]!);
        expect(verifySessionRole(cookie)).toEqual({ role, bankCode });
        expect(
          resolveServerSessionRole(cookie, null).isAuthorizedForExport,
        ).toBe(role === "bank_finance");
      }
      expect(JSON.parse(evidenceText())).toEqual({
        runtimeSha: candidateSha,
        workflowSha: candidateSha,
        source: "shared_dev_demo_login",
        limitation: BANK_LOGIN_SOURCES.shared_dev_demo_login,
        bankCode,
        roles,
        signedIn: roles,
        errors: [],
      });
      expect(BANK_LOGIN_SOURCES.shared_dev_demo_login).toContain(
        "does not prove that the production sign-in issues the right role",
      );
      expect(BANK_SESSION_COOKIE).toBe(BANK_CONSOLE_SESSION_COOKIE);
      // The cross-tenant session is still missing, so the run still fails.
      expect(
        listMissingLiveInputs({
          SR_LIVE_DOC_LIVE_SESSION_COOKIE: published.bank_finance,
          SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER:
            published.bank_ops_viewer,
          [TENANT_SESSION_ENV_KEY]: "a.b.c",
        }).filter((name) => name.includes("SESSION")),
      ).toEqual(["SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT"]);
    });

    it("sends nothing to the login when stored cookies are chosen", async () => {
      const result = await signIn({
        SR_LIVE_DOC_BANK_LOGIN_SOURCE: "stored_cookie",
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(requests).toEqual([]);
      expect(outputs()).toEqual({});
      expect(JSON.parse(evidenceText())).toMatchObject({
        source: "stored_cookie",
        limitation: BANK_LOGIN_SOURCES.stored_cookie,
        bankCode,
        roles,
        signedIn: [],
        errors: [],
      });
    });

    describe("ends the run and publishes neither session", () => {
      const dropSession = (headers: Headers) => {
        const kept = headers
          .getSetCookie()
          .filter((cookie) => !cookie.startsWith(BANK_CONSOLE_SESSION_COOKIE));
        headers.delete("set-cookie");
        for (const cookie of kept) headers.append("set-cookie", cookie);
      };
      const replaceSession = (value: string) => (headers: Headers) => {
        dropSession(headers);
        headers.append("set-cookie", `${BANK_CONSOLE_SESSION_COOKIE}=${value}`);
      };

      it.each<[string, () => void, string, number]>([
        [
          "the login is closed",
          () => vi.stubEnv("BANK_CONSOLE_DEMO_LOGIN", "false"),
          "for bank_finance was refused: HTTP 403 (FORBIDDEN)",
          1,
        ],
        [
          "no cookie comes back",
          () => (answer = dropSession),
          "for bank_finance returned no session cookie",
          1,
        ],
        [
          "the cookie is empty",
          () => (answer = replaceSession("; Path=/")),
          "for bank_finance returned no session cookie",
          1,
        ],
        [
          "the cookie is not a signed session",
          () => (answer = replaceSession("bank_finance%3Aacme")),
          "for bank_finance returned no usable session",
          1,
        ],
        [
          "the cookie cannot be decoded",
          () => (answer = replaceSession("%E0%A4%A")),
          "for bank_finance returned no usable session",
          1,
        ],
        [
          "the first session has another role",
          () => (rewrite = (body) => ({ ...body, role: "bank_ops_viewer" })),
          "for bank_finance returned a session for another role",
          1,
        ],
        [
          "the second session has another role",
          () => (rewrite = (body) => ({ ...body, role: "bank_finance" })),
          "for bank_ops_viewer returned a session for another role",
          2,
        ],
        [
          "the session has another bank",
          () => (rewrite = (body) => ({ ...body, bank: "contoso" })),
          "for bank_finance returned a session for another bank",
          1,
        ],
        [
          "another version answers",
          () =>
            (answer = (headers) =>
              headers.set("x-drts-candidate-sha", "e".repeat(40))),
          "for bank_finance was answered by another version",
          1,
        ],
      ])("when %s", async (_name, arrange, message, sent) => {
        arrange();
        const result = await signIn();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
        expect(requests).toHaveLength(sent);
        expect(outputs()).toEqual({});
        const record = JSON.parse(evidenceText());
        expect(record.signedIn).toEqual(roles.slice(0, sent - 1));
        expect(record.errors).toEqual([expect.stringContaining(message)]);
        // Neither the log nor the record repeats a cookie or the ID token.
        for (const content of [result.stderr, evidenceText()]) {
          expect(content).not.toMatch(/[0-9a-f]{64}/);
          expect(content).not.toContain(idToken);
        }
      });

      it.each<[string, Record<string, string>, string]>([
        [
          "the source is not one of the two",
          { SR_LIVE_DOC_BANK_LOGIN_SOURCE: "" },
          "bank_login_source must be one of",
        ],
        [
          "there is no live target",
          { SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "" },
          "SR_LIVE_DOC_LIVE_TARGET_ORIGIN must be an https origin",
        ],
        [
          "the live target is not https",
          { SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "http://bank.example.invalid" },
          "SR_LIVE_DOC_LIVE_TARGET_ORIGIN must be an https origin",
        ],
        [
          "there is no ID token",
          { SR_LIVE_DOC_ID_TOKEN_TARGET: "" },
          "no usable Google ID token",
        ],
        [
          "there is no bank code",
          { SR_LIVE_DOC_LIVE_BANK_CODE: "" },
          "needs live_bank_code",
        ],
        [
          "nothing listens at the live target",
          { SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "http://127.0.0.1:1" },
          "for bank_finance got no answer",
        ],
      ])("without a request when %s", async (_name, env, message) => {
        const result = await signIn(env);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
        expect(requests).toEqual([]);
        expect(outputs()).toEqual({});
      });
    });

    it("keeps cookies and the ID token out of the log and every uploaded file", async () => {
      const result = await signIn();
      const published = outputs();
      const forms = roles.flatMap((role) => {
        const decoded = decodeURIComponent(published[role]!);
        return [
          encodeURIComponent(decoded),
          decoded,
          decoded.slice(decoded.lastIndexOf(".") + 1),
        ];
      });
      expect(new Set(forms).size).toBe(6);

      // GitHub consumes an add-mask line and turns %25 back into %.
      const lines = result.stdout.split("\n");
      const masked = lines
        .filter((line) => line.startsWith("::add-mask::"))
        .map((line) => line.slice(12).replaceAll("%25", "%"));
      expect(new Set(masked)).toEqual(new Set(forms));
      const log = lines.filter((line) => !line.startsWith("::add-mask::"));
      for (const secret of [...forms, idToken]) {
        expect(log.join("\n") + result.stderr).not.toContain(secret);
        expect(evidenceText()).not.toContain(secret);
      }

      // Plant every form in every file, then run the workflow's status step.
      const leak = [...forms, idToken].map((form) => `leak ${form} end`);
      writeFileSync(join(evidenceDir(), "execution-log.txt"), leak.join("\n"));
      for (const name of [
        "bank-login.json",
        "evidence-runner-record.json",
        "shared-dev-artifact-roundtrip.json",
        "tenant-session.json",
        "test-report.json",
      ])
        writeFileSync(
          join(evidenceDir(), name),
          JSON.stringify({ failureMessages: leak }),
        );
      const statusEnv = Object.fromEntries(
        Object.values(BANK_LOGIN_ROLES).map((name) => [
          name,
          resolveStepEnv(
            "Record run status",
            name,
            "shared_dev_demo_login",
            {},
            published,
          ).value,
        ]),
      );
      const recorded = await runWorkflowStep(
        "Record run status",
        {
          ...statusEnv,
          SR_LIVE_DOC_ID_TOKEN_TARGET: idToken,
          SR_LIVE_DOC_BANK_LOGIN_SOURCE: "shared_dev_demo_login",
          BANK_LOGIN_OUTCOME: "success",
        },
        root,
      );
      expect(recorded.stderr).toBe("");
      expect(recorded.status).toBe(0);
      const uploaded = String(
        step("Upload execution log, test report, evidence, and run status")
          .with!.path,
      )
        .trim()
        .split("\n")
        .map((entry) => entry.trim());
      const evidenceUploaded = uploaded
        .filter((entry) =>
          entry.startsWith(".artifacts/live-document-acceptance/"),
        )
        .map((entry) => entry.split("/").pop()!);
      expect(readdirSync(evidenceDir()).sort()).toEqual(
        [...evidenceUploaded].sort(),
      );
      for (const relPath of uploaded) {
        if (!existsSync(join(root, relPath))) continue;
        const content = readFileSync(join(root, relPath), "utf8");
        for (const secret of [...forms, idToken])
          expect(content, relPath).not.toContain(secret);
        if (relPath !== ".artifacts/live-document-acceptance/run-status.json")
          expect(content.match(/leak \[REDACTED\] end/g), relPath).toHaveLength(
            7,
          );
      }
      expect(
        JSON.parse(
          readFileSync(join(evidenceDir(), "run-status.json"), "utf8"),
        ),
      ).toMatchObject({
        bank_login_source: "shared_dev_demo_login",
        bank_login_outcome: "success",
      });
    });

    it("gives the cases one source and never falls back to the other", () => {
      const secrets = {
        SR_LIVE_DOC_LIVE_SESSION_COOKIE: "stored-finance",
        SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER: "stored-viewer",
      };
      const signedIn = {
        bank_finance: "demo-finance",
        bank_ops_viewer: "demo-viewer",
      };
      for (const stepKey of ["harness", "Record run status"])
        for (const [role, name] of Object.entries(BANK_LOGIN_ROLES)) {
          const resolveFrom = (
            source: string,
            stored: Record<string, string>,
            demo: Record<string, string>,
          ) => resolveStepEnv(stepKey, name, source, stored, demo);
          expect(resolveFrom("stored_cookie", secrets, {})).toEqual({
            value: secrets[name],
            read: [name],
          });
          expect(resolveFrom("stored_cookie", {}, {}).value).toBe("");
          for (const demo of [signedIn, {} as Record<string, string>])
            expect(resolveFrom("shared_dev_demo_login", secrets, demo)).toEqual(
              { value: demo[role as keyof typeof demo] ?? "", read: [] },
            );
        }
      // Those two steps are the only places that name either secret.
      for (const name of Object.values(BANK_LOGIN_ROLES)) {
        expect(workflowText.split(`secrets.${name} `)).toHaveLength(3);
        expect(acceptance.env).not.toHaveProperty(name);
      }
    });
  },
);

describe("SR-LIVE-DOC-001-DEV-7: second-tenant temporary login in live mode", () => {
  it("supplies the cross-tenant session via second-tenant-session.ts instead of a GitHub secret", () => {
    const missingWithoutWrapper = listMissingLiveInputs({
      [TENANT_SESSION_ENV_KEY]: "header.payload.tenant",
      SR_LIVE_DOC_LIVE_SESSION_COOKIE: "bank_finance:acme.sig",
      SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER:
        "bank_ops_viewer:acme.sig",
      SR_LIVE_DOC_LIVE_API_ORIGIN: "https://api.example.invalid",
      SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN: "https://tenant.example.invalid",
      SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN: "https://admin.example.invalid",
      SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH: "/invoice",
      SR_LIVE_DOC_LIVE_PLACARD_PATH: "/placard",
      SR_LIVE_DOC_LIVE_REPORT_PATH: "/report",
    });
    expect(missingWithoutWrapper).toEqual([
      "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
    ]);

    expect(workflowText).not.toContain(
      "secrets.SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
    );
    expect(acceptance.env).not.toHaveProperty(
      "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
    );
    const harness = step("harness");
    expect(harness.run).toContain(
      "tests/e2e/shared-dev-second-tenant/second-tenant-session.ts",
    );
    expect(harness.run).toContain("run --");
    expect(harness.run).toMatch(
      /second-tenant-session\.ts[\s\S]*run -- "\$\{vitest_cmd\[@\]\}"[\s\S]*\|\s*tee -a/,
    );
    expect(harness.env).toMatchObject({
      EXPECTED_RUNTIME_SHA:
        "${{ github.event.inputs.candidate_sha || github.sha }}",
      SECOND_TENANT_API_ID_TOKEN:
        "${{ steps.id_token_second_tenant_api.outputs.id_token }}",
      SECOND_TENANT_ADMIN_ID_TOKEN:
        "${{ steps.id_token_second_tenant_admin.outputs.id_token }}",
      SECOND_TENANT_TIME_LIMIT_SECONDS: "480",
    });
  });

  it("mints dedicated API and platform-admin ID tokens matching liveOrigin without exporting them to GITHUB_ENV", () => {
    const apiMint = step("id_token_second_tenant_api");
    const adminMint = step("id_token_second_tenant_admin");
    expect(apiMint.if).toBe(
      "${{ github.event.inputs.live_target_origin != '' }}",
    );
    expect(adminMint.if).toBe(
      "${{ github.event.inputs.live_target_origin != '' }}",
    );
    expect(apiMint.with).toMatchObject({
      token_format: "id_token",
      id_token_audience: liveOrigin("api"),
      create_credentials_file: false,
      export_environment_variables: false,
    });
    expect(adminMint.with).toMatchObject({
      token_format: "id_token",
      id_token_audience: liveOrigin("admin"),
      create_credentials_file: false,
      export_environment_variables: false,
    });
    const inject = step("Inject ID tokens into environment");
    expect(inject.run).not.toContain("id_token_second_tenant_api");
    expect(inject.run).not.toContain("id_token_second_tenant_admin");
    expect(step("id_token_tenant_session").id).not.toBe(apiMint.id);
    expect(step("id_token_api").id).not.toBe(apiMint.id);
    expect(step("id_token_platform").id).not.toBe(adminMint.id);
    expect(stepIndex("id_token_second_tenant_api")).toBeLessThan(
      stepIndex("Inject ID tokens into environment"),
    );
    expect(stepIndex("id_token_second_tenant_admin")).toBeLessThan(
      stepIndex("Inject ID tokens into environment"),
    );
  });

  it("uses replay-safe x-serverless-authorization tokens that do not collide with one-shot workload assertions", async () => {
    const identity = new IdentityRepository();
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const apiAud = liveOrigin("api");
    const now = Math.floor(Date.now() / 1000);
    const makeJwt = (jti: string) => {
      const b64 = (obj: unknown) =>
        Buffer.from(JSON.stringify(obj)).toString("base64url");
      const unsigned = `${b64({ alg: "RS256", typ: "JWT", kid: "k1" })}.${b64({
        iss: "https://accounts.google.com",
        sub: "svc-sub-1",
        aud: apiAud,
        email: "deployer@example.invalid",
        email_verified: true,
        iat: now,
        exp: now + 3600,
        jti,
      })}`;
      const sig = sign(
        "RSA-SHA256",
        Buffer.from(unsigned),
        privateKey,
      ).toString("base64url");
      return `${unsigned}.${sig}`;
    };
    const tenantExchangeAssertion = makeJwt("one-shot-exchange");
    const secondTenantApiToken = makeJwt("second-tenant-invoker");

    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (async (input: string, init?: RequestInit) =>
      String(input).startsWith("https://www.googleapis.com/")
        ? Response.json({
            keys: [
              {
                ...publicKey.export({ format: "jwk" }),
                kid: "k1",
                alg: "RS256",
                use: "sig",
              },
            ],
          })
        : realFetch(input, init)) as typeof fetch);
    vi.stubEnv(
      "WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS",
      JSON.stringify([
        {
          principalId: "offline-deployer",
          serviceAccountEmail: "deployer@example.invalid",
          allowedTokenAudiences: [apiAud],
          routeScopes: ["POST auth/token"],
          roles: ["system"],
          scopes: [],
        },
      ]),
    );
    const adapter = new GoogleWorkloadIdentityAdapter(identity);

    try {
      // The exchange assertion is consumed once and replayed requests are rejected.
      await adapter.verifyServicePrincipal(
        { "x-drts-google-id-token": tenantExchangeAssertion },
        { requestPath: "/api/auth/token", requestMethod: "POST" },
      );
      await expect(
        adapter.verifyServicePrincipal(
          { "x-drts-google-id-token": tenantExchangeAssertion },
          { requestPath: "/api/auth/token", requestMethod: "POST" },
        ),
      ).rejects.toMatchObject({ code: "WORKLOAD_ASSERTION_REPLAYED" });

      // The separate second-tenant invoker token travels in x-serverless-authorization
      // and is ignored by GoogleWorkloadIdentityAdapter's header check and by
      // BootstrapAuthGuard's system-only fallback on non-system routes.
      const guard = new BootstrapAuthGuard(
        { getAllAndOverride: () => undefined } as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        adapter,
      );
      const tryFallback = (
        guard as unknown as {
          tryGoogleWorkloadIdentityFallback(
            token: string,
            url: string,
            method: string,
            policy: { allowedRealms: string[]; routeKey?: string },
          ): Promise<unknown>;
        }
      ).tryGoogleWorkloadIdentityFallback.bind(guard);
      for (let i = 0; i < 2; i++) {
        expect(
          await tryFallback(
            secondTenantApiToken,
            "/api/platform-admin/tenants",
            "GET",
            { allowedRealms: ["platform"] },
          ),
        ).toBeNull();
      }
      // Even if passed directly, the distinct token was never consumed.
      await expect(
        adapter.verifyServicePrincipal(
          { "x-drts-google-id-token": secondTenantApiToken },
          { requestPath: "/api/auth/token", requestMethod: "POST" },
        ),
      ).resolves.toMatchObject({ principalId: "offline-deployer" });
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("delivers SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT only inside the child process env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-second-tenant-"));
    const childFile = join(dir, "child-env.json");
    const sha = "a".repeat(40);
    const sessionJwt = "hdr.pld.cross-session-sig";
    const apiToken = "api-invoker-tok";
    const adminToken = "admin-invoker-tok";
    const mailbox = "box@mail.drts.test";
    const recipient = "box+pwd-tenant@mail.drts.test";
    let memberStatus = "invited";
    const expiresAt = "2026-12-25T12:00:00.000Z";
    const fakeFetch: typeof fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      const p = url.pathname;
      const m = init.method ?? "GET";
      const h = { "x-drts-candidate-sha": sha };
      if (url.origin === liveOrigin("admin"))
        return Response.json(
          { token: "adm-tok", sessionId: "adm-s" },
          { headers: h },
        );
      if (p === "/api/auth/session" && url.origin === liveOrigin("api")) {
        const auth = new Headers(init.headers).get("x-drts-authorization");
        if (auth === `Bearer ${sessionJwt}`)
          return Response.json(
            { error: { code: "JWT_INVALID" } },
            { status: 401, headers: h },
          );
        return Response.json(
          {
            data: {
              active: true,
              identity: {
                principal_id: "adm-p",
                realm: "platform",
                actor_type: "platform_admin",
                session_id: "adm-s",
              },
            },
          },
          { headers: h },
        );
      }
      if (p === "/api/auth/logout")
        return Response.json({ data: { revoked: true } }, { headers: h });
      if (p === "/api/platform-admin/tenants" && m === "GET")
        return Response.json(
          {
            data: {
              items: [
                {
                  id: SECOND_TENANT_ID,
                  code: SECOND_TENANT_SPEC.code,
                  name: SECOND_TENANT_SPEC.name,
                  status: "active",
                },
              ],
            },
          },
          { headers: h },
        );
      if (p === "/api/identity/step-up-proofs")
        return Response.json(
          { data: { step_up_reference: "stepup-ref" } },
          { headers: h },
        );
      if (p === "/api/tenant/users" && m === "GET")
        return Response.json(
          {
            data: {
              items:
                memberStatus === "none"
                  ? []
                  : [
                      {
                        user_id: "u1",
                        email: recipient,
                        display_name: SECOND_TENANT_MEMBER.displayName,
                        role_code: SECOND_TENANT_MEMBER.roleCode,
                        status: memberStatus,
                      },
                    ],
            },
          },
          { headers: h },
        );
      if (p === "/api/tenant/users/u1/role" && m === "POST") {
        memberStatus = JSON.parse(String(init.body)).status;
        return Response.json(
          { data: { status: memberStatus } },
          { headers: h },
        );
      }
      if (p === "/api/tenant/users/u1/invitation/resend")
        return Response.json(
          { data: { delivery_status: "delivered", expires_at: expiresAt } },
          { headers: h },
        );
      if (p === "/api/auth/tenant/invitation/accept-with-password")
        return Response.json({ data: { ok: true } }, { headers: h });
      if (p === "/api/auth/tenant/password-login")
        return new Response(JSON.stringify({ data: { ok: true } }), {
          status: 200,
          headers: {
            ...h,
            "content-type": "application/json",
            "set-cookie": `drts_tenant_session=${sessionJwt}; Path=/; HttpOnly`,
          },
        });
      if (p === "/api/auth/session" && url.origin === liveOrigin("tenant"))
        return Response.json(
          {
            data: {
              active: true,
              identity: {
                realm: "tenant",
                tenant_id: SECOND_TENANT_ID,
                roles: ["tenant_viewer"],
                scopes: ["tenant:billing:read"],
              },
            },
          },
          { headers: h },
        );
      throw new Error(`unexpected ${url.origin} ${m} ${p}`);
    };
    const parentEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GITHUB_ACTIONS: "true",
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_GCP_REGION: "us-central1",
      EXPECTED_RUNTIME_SHA: sha,
      SECOND_TENANT_API_ID_TOKEN: apiToken,
      SECOND_TENANT_ADMIN_ID_TOKEN: adminToken,
      [TENANT_SESSION_ENV_KEY]: "header.payload.tenant",
      SR_LIVE_DOC_LIVE_SESSION_COOKIE: "bank_finance:acme.sig",
      SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER: "viewer:acme.sig",
      SR_LIVE_DOC_LIVE_API_ORIGIN: "https://api.example.invalid",
      SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN: "https://tenant.example.invalid",
      SR_LIVE_DOC_LIVE_PLATFORM_ADMIN_ORIGIN: "https://admin.example.invalid",
      SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH: "/inv",
      SR_LIVE_DOC_LIVE_PLACARD_PATH: "/pl",
      SR_LIVE_DOC_LIVE_REPORT_PATH: "/rp",
    };
    try {
      const printed: string[] = [];
      const code = await runSecondTenantCommand(
        [
          "run",
          "--",
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(childFile)}, JSON.stringify(process.env));`,
        ],
        parentEnv,
        {
          evidenceDir: dir,
          print: (line) => printed.push(line),
          replace: {
            fetch: fakeFetch,
            describe: async (name) => {
              const service = (["api", "admin", "tenant"] as const).find(
                (key) => liveOrigin(key).startsWith(`https://${name}-`),
              )!;
              const rev = `${name}-00001-abc`;
              return {
                spec: {
                  template: {
                    spec: {
                      containers: [
                        { env: [{ name: "DRTS_CANDIDATE_SHA", value: sha }] },
                      ],
                    },
                  },
                },
                status: {
                  url: liveOrigin(service),
                  latestReadyRevisionName: rev,
                  latestCreatedRevisionName: rev,
                  traffic: [{ revisionName: rev, percent: 100 }],
                },
              };
            },
            askMailbox: async (req) => {
              if (req.mode === "resolve")
                return {
                  mailbox,
                  recipients: { tenant: recipient },
                };
              if (req.mode === "baseline") return { baseline_uid: 1 };
              if (req.mode === "observe")
                return {
                  uid: 2,
                  recipients: [recipient],
                  subject: "You're invited to join your DRTS tenant workspace",
                  link: `${liveOrigin("tenant")}/invite?token=ti_abc123456789`,
                  expires_at: expiresAt,
                };
              throw new MailboxHelperError("unexpected");
            },
          },
        },
      );
      expect(code, printed.join("\n")).toBe(0);
      expect(parentEnv[SECOND_TENANT_SESSION_ENV]).toBeUndefined();
      const childEnv = JSON.parse(readFileSync(childFile, "utf8"));
      expect(childEnv[SECOND_TENANT_SESSION_ENV]).toBe(sessionJwt);
      expect(childEnv.SECOND_TENANT_API_ID_TOKEN).toBeUndefined();
      expect(childEnv.SECOND_TENANT_ADMIN_ID_TOKEN).toBeUndefined();
      expect(listMissingLiveInputs(childEnv)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts sessions, ID tokens, emails, passwords, and invitation links from all 9 uploaded files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-redact-9-"));
    try {
      const fakeJwt =
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.sig_part_0123456789";
      const fakeSession = "opaque-cross-tenant-session-value-999";
      const fakeApiId = "opaque-second-tenant-api-id-token-123";
      const fakeAdminId = "opaque-second-tenant-admin-id-token-456";
      const fakeEmail = "test.user+pwd-tenant@mail.drts.test";
      const fakeEmailEncoded = encodeURIComponent(fakeEmail);
      const fakePassword = "Aa7!superSecretPasswordXYZ";
      const fakeInviteUrl =
        "https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app/invite?token=ti_secretInviteToken987654";

      const planted = [
        `cookie: drts_tenant_session=${fakeSession}`,
        `jwt: ${fakeJwt}`,
        `api_id: ${fakeApiId}`,
        `admin_id: ${fakeAdminId}`,
        `email: ${fakeEmail} encoded=${fakeEmailEncoded}`,
        JSON.stringify({ password: fakePassword }),
        `invite: ${fakeInviteUrl}`,
      ].join("\n");

      const uploadedPaths = String(
        step("Upload execution log, test report, evidence, and run status")
          .with!.path,
      )
        .trim()
        .split("\n")
        .map((line) => line.trim());
      expect(uploadedPaths).toHaveLength(9);
      expect(uploadedPaths).toContain(
        ".artifacts/shared-dev-second-tenant/receipt.json",
      );
      expect(uploadedPaths).toContain(
        ".artifacts/shared-dev-second-tenant/cleanup.json",
      );

      const writePlanted = () => {
        for (const relPath of uploadedPaths) {
          if (relPath.endsWith("/run-status.json")) continue;
          const full = join(dir, relPath);
          mkdirSync(join(full, ".."), { recursive: true });
          writeFileSync(
            full,
            relPath.endsWith(".json")
              ? JSON.stringify({
                  note: planted,
                  cleanup: { confirmed: true },
                })
              : planted,
          );
        }
      };

      const baseStatusEnv = {
        CANDIDATE_SHA: "a".repeat(40),
        WORKFLOW_SHA: "b".repeat(40),
        INSTALL_OUTCOME: "success",
        HARNESS_OUTCOME: "success",
        GATE_OUTCOME: "success",
        TENANT_SESSION_OUTCOME: "skipped",
        TENANT_SESSION_REVOKE_OUTCOME: "skipped",
        SECOND_TENANT_CLEANUP_OUTCOME: "success",
        SHARED_DEV_ROUNDTRIP_ENABLED: "false",
        SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
        SHARED_DEV_BANK_CHECK_ENABLED: "false",
        SHARED_DEV_BANK_CHECK_OUTCOME: "skipped",
        LIVE_TARGET_SUPPLIED: "true",
      };

      // Counterexample: without the two second-tenant ID token env vars, opaque
      // tokens planted in receipt.json survive (proves the redaction list is non-vacuous).
      writePlanted();
      const unredacted = await runWorkflowStep(
        "Record run status",
        baseStatusEnv,
        dir,
      );
      expect(unredacted.status).toBe(0);
      const unredactedReceipt = readFileSync(
        join(dir, ".artifacts/shared-dev-second-tenant/receipt.json"),
        "utf8",
      );
      expect(unredactedReceipt).toContain(fakeApiId);
      expect(unredactedReceipt).toContain(fakeAdminId);

      // Re-plant all 9 files and run with the workflow's full redaction env.
      writePlanted();
      const recorded = await runWorkflowStep(
        "Record run status",
        {
          ...baseStatusEnv,
          SECOND_TENANT_API_ID_TOKEN: fakeApiId,
          SECOND_TENANT_ADMIN_ID_TOKEN: fakeAdminId,
        },
        dir,
      );
      expect(recorded.stderr).toBe("");
      expect(recorded.status).toBe(0);

      for (const relPath of uploadedPaths) {
        const content = readFileSync(join(dir, relPath), "utf8");
        for (const secret of [
          fakeJwt,
          fakeSession,
          fakeApiId,
          fakeAdminId,
          fakeEmail,
          fakeEmailEncoded,
          fakePassword,
          fakeInviteUrl,
          "ti_secretInviteToken987654",
        ])
          expect(content, relPath).not.toContain(secret);
      }
      expect(
        JSON.parse(
          readFileSync(
            join(dir, ".artifacts/live-document-acceptance/run-status.json"),
            "utf8",
          ),
        ),
      ).toMatchObject({
        mode: "live_acceptance",
        status: "passed",
        second_tenant_cleanup_outcome: "success",
        second_tenant_receipt_present: true,
        second_tenant_receipt_cleanup_confirmed: true,
        second_tenant_cleanup_evidence_present: true,
        second_tenant_cleanup_confirmed: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SR-LIVE-DOC-001-DEV-10: live case timeout & controlled-download identity header", () => {
  const liveTestPath = join(
    repoRoot,
    "tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts",
  );
  const liveTestSource = readFileSync(liveTestPath, "utf8");

  it("exports LIVE_CASE_TIMEOUT_MS=90_000 within the 480s second-tenant budget", () => {
    expect(LIVE_CASE_TIMEOUT_MS).toBe(90_000);
    expect(LIVE_CASE_TIMEOUT_MS * 4).toBeLessThanOrEqual(480_000);

    const networkedCaseTitles = [
      "downloads a real bank statement and requires SIGNED status and candidate SHA match",
      "rejects bank_ops_viewer from accessing bank statements with business denial and rejects forged sessions",
      "tenant invoice download/reissue via authorized metadata",
      "placard and report download via authorized metadata",
    ];
    for (const title of networkedCaseTitles) {
      expect(liveTestSource, title).toContain(JSON.stringify(title));
    }
    const timeoutMatches =
      liveTestSource.match(/,\s*LIVE_CASE_TIMEOUT_MS,?\s*\);/g) ?? [];
    expect(timeoutMatches).toHaveLength(4);
  });

  it("buildControlledDownloadHeaders places Google ID token only in x-serverless-authorization", () => {
    expect(buildControlledDownloadHeaders("google-id.tok.sig")).toEqual({
      "x-serverless-authorization": "Bearer google-id.tok.sig",
    });
    expect(buildControlledDownloadHeaders("  trimmed.tok.sig  ")).toEqual({
      "x-serverless-authorization": "Bearer trimmed.tok.sig",
    });
    expect(buildControlledDownloadHeaders(null)).toEqual({});
    expect(buildControlledDownloadHeaders(undefined)).toEqual({});
    expect(buildControlledDownloadHeaders("   ")).toEqual({});

    expect(liveTestSource).not.toContain('apiHeaders["authorization"]');
    expect(
      liveTestSource.match(/buildControlledDownloadHeaders\(apiIdToken\)/g) ??
        [],
    ).toHaveLength(2);
  });

  it("passes BootstrapAuthGuard on @OpenRoute() /api/downloads with x-serverless-authorization while authorization Bearer triggers 401 JWT_INVALID", async () => {
    vi.stubEnv("JWT_SECRET", "offline-jwt-secret");
    vi.stubEnv("JWT_ISSUER", "offline-issuer");
    vi.stubEnv("JWT_AUDIENCE", "offline-audience");
    try {
      const store = new InMemoryDocumentArtifactStore();
      const record = await store.put({
        kind: "tenant-invoice",
        subjectId: "inv-guard-check",
        mimeType: "application/pdf",
        bytes: Buffer.from("%PDF-1.4 guard-check"),
      });
      const expired = createControlledDownloadMetadata({
        kind: "tenant-invoice",
        subjectId: "inv-guard-check",
        manifestHash: record.sha256,
        createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      });
      const { Reflector } = createRequire(
        join(repoRoot, "apps/api/package.json"),
      )("@nestjs/core") as { Reflector: new () => never };
      const jwtAuth = new JwtAuthService(
        new IdentityRepository(),
        undefined as never,
      );
      const guard = new BootstrapAuthGuard(new Reflector(), jwtAuth);
      const invokeGuard = (headers: Record<string, string>) => {
        const request: any = {
          headers,
          method: "GET",
          originalUrl: `/api${expired.downloadUrl}`,
          url: `/api${expired.downloadUrl}`,
        };
        return guard.canActivate({
          switchToHttp: () => ({ getRequest: () => request }),
          getHandler: () => ControlledDownloadController.prototype.resolve,
          getClass: () => ControlledDownloadController,
        } as never);
      };

      await expect(
        invokeGuard({ authorization: "Bearer invalid.google.id.token" }),
      ).rejects.toMatchObject({
        code: "JWT_INVALID",
      });

      expect(
        invokeGuard(buildControlledDownloadHeaders("invalid.google.id.token")),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
