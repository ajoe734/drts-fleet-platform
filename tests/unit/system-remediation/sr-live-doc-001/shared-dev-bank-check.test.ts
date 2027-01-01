import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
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
import { text } from "node:stream/consumers";
import { NextRequest } from "next/server";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { createPdfSignatureHeaders } from "../../../../apps/bank-console-web/app/artifacts/artifact-crypto";
import {
  BANK_CONSOLE_SESSION_COOKIE,
  resolveServerSessionRole,
  verifySessionRole,
} from "../../../../apps/bank-console-web/lib/session";
import {
  sha256Hex,
  type FetchLike,
} from "../../../e2e/system-remediation/sr-live-doc-001/live-document-runner";
import {
  discoverStatementDownloadLink,
  fingerprintPublicKeyPem,
  MISSING_REAL_ROLE_SESSIONS,
  runSharedDevBankCheck,
  // @ts-expect-error -- TS7016: no declaration file for shared-dev-bank-check.mjs
} from "../../../e2e/system-remediation/sr-live-doc-001/shared-dev-bank-check.mjs";

const repoRoot = resolve(__dirname, "../../../..");
const VERIFIER_SCRIPT_PATH = join(
  __dirname,
  "../sr-bank-003/verify_artifact.py",
);
const SCRIPT_PATH =
  "tests/e2e/system-remediation/sr-live-doc-001/shared-dev-bank-check.mjs";

const requireHere = createRequire(import.meta.url);
const { load } = createRequire(requireHere.resolve("eslint/package.json"))(
  "js-yaml",
) as { load: (source: string) => unknown };

const workflowText = readFileSync(
  join(repoRoot, ".github/workflows/live-document-acceptance.yml"),
  "utf8",
);
const workflow = load(workflowText) as {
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
};
const steps = workflow.jobs.acceptance.steps;
const findStep = (key: string) =>
  steps.find((s) => s.id === key || s.name === key)!;

function generateTestRsaKeyPair() {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function makeMinimalPdf(label: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Label (${label}) >>\nendobj\n%%EOF\n`,
    "utf-8",
  );
}

function parseCookieHeader(cookieHeader: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const name = trimmed.slice(0, eq).trim();
    const rawVal = trimmed.slice(eq + 1).trim();
    try {
      result[name] = decodeURIComponent(rawVal);
    } catch {
      result[name] = rawVal;
    }
  }
  return result;
}

async function runBashStep(
  script: string,
  env: Record<string, string>,
  cwd: string,
) {
  const child = spawn("bash", ["-e", "-c", script], {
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

async function runTsxCli(env: Record<string, string>, cwd = repoRoot) {
  const child = spawn("./node_modules/.bin/tsx", [SCRIPT_PATH], {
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

describe(
  "DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-5: shared-dev bank statement check",
  {
    timeout: 30_000,
  },
  () => {
    const candidateSha = "c".repeat(40);
    const workflowSha = "b".repeat(40);
    const idToken = "opaque-google-id-token-for-bank-check-0123456789";
    const bankCode = "acme";
    const defaultStatementId = "STM-ACME-202606";
    const keyId = "bank-signer-test-v1";
    const pdfBytes = makeMinimalPdf("STM-ACME-202606");

    let bankLogin: (request: NextRequest) => Promise<Response>;
    let keyPair: { publicKey: string; privateKey: string };
    let wrongKeyPair: { publicKey: string; privateKey: string };

    let root: string;
    let server: Server;
    let origin: string;
    let pubKeyPath: string;
    let evidencePath: string;
    let logPath: string;
    let outputPath: string;
    let envFilePath: string;

    let requests: Array<{
      method: string;
      path: string;
      authorization?: string;
      cookie?: string;
      body?: string;
    }>;
    let statementsMode:
      | "available"
      | "available_degraded"
      | "empty"
      | "unavailable"
      | "expired"
      | "degraded"
      | "permission_denied";
    let tamperPdfAfterSigning: boolean;
    let shaOverride: (
      routeKey:
        | "login_bank_finance"
        | "login_bank_ops_viewer"
        | "statements"
        | "pdf_200"
        | "reject_bank_ops_viewer"
        | "reject_role_tampering"
        | "reject_forged_session",
    ) => string | null | undefined;
    let rejectOverride: (
      kind:
        | "reject_bank_ops_viewer"
        | "reject_role_tampering"
        | "reject_forged_session",
    ) =>
      | {
          status?: number;
          headers?: Record<string, string>;
          body?: Buffer | string;
        }
      | undefined;

    let capturedLogs: string[];
    let capturedErrors: string[];
    let loginCount: number;

    beforeAll(async () => {
      keyPair = generateTestRsaKeyPair();
      wrongKeyPair = generateTestRsaKeyPair();
      const bankConsole = join(repoRoot, "apps/bank-console-web");
      vi.stubEnv("TSX_TSCONFIG_PATH", join(bankConsole, "tsconfig.json"));
      const { require: requireTs } = await import("tsx/cjs/api");
      bankLogin = requireTs(
        join(bankConsole, "app/api/auth/login/route.ts"),
        import.meta.url,
      ).POST;
      vi.unstubAllEnvs();
    });

    beforeEach(async () => {
      root = mkdtempSync(join(tmpdir(), "shared-dev-bank-check-"));
      const evidenceDir = join(root, ".artifacts/live-document-acceptance");
      mkdirSync(evidenceDir, { recursive: true });
      pubKeyPath = join(evidenceDir, "live-public-key.pem");
      evidencePath = join(evidenceDir, "shared-dev-bank-check.json");
      logPath = join(evidenceDir, "execution-log.txt");
      outputPath = join(root, "github-output");
      envFilePath = join(root, "github-env");
      writeFileSync(pubKeyPath, keyPair.publicKey);

      requests = [];
      statementsMode = "available";
      tamperPdfAfterSigning = false;
      shaOverride = () => undefined;
      rejectOverride = () => undefined;
      capturedLogs = [];
      capturedErrors = [];
      loginCount = 0;

      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("DRTS_ENV", "development");
      vi.stubEnv("BANK_CONSOLE_DEMO_LOGIN", "true");
      vi.stubEnv("BANK_SESSION_SECRET", randomBytes(32).toString("hex"));
      vi.stubEnv("BANK_ARTIFACT_SIGNING_PRIVATE_KEY", keyPair.privateKey);
      vi.stubEnv("BANK_ARTIFACT_SIGNING_KEY_ID", keyId);

      const setShaHeader = (
        headers: Headers,
        routeKey: Parameters<typeof shaOverride>[0],
      ) => {
        const override = shaOverride(routeKey);
        if (override === null) {
          headers.delete("x-drts-candidate-sha");
        } else {
          headers.set("x-drts-candidate-sha", override ?? candidateSha);
        }
      };

      server = createServer((req, res) => {
        void (async () => {
          const rawUrl = req.url ?? "/";
          const url = new URL(rawUrl, origin);
          const bodyText = await text(req);
          const cookieHeader = req.headers.cookie ?? "";
          const authorization = req.headers.authorization;
          requests.push({
            method: req.method ?? "GET",
            path: url.pathname + url.search,
            ...(authorization ? { authorization } : {}),
            ...(cookieHeader ? { cookie: cookieHeader } : {}),
            ...(bodyText ? { body: bodyText } : {}),
          });

          // 1. Product login route
          if (req.method === "POST" && url.pathname === "/api/auth/login") {
            loginCount += 1;
            const parsedBody = JSON.parse(bodyText || "{}") as {
              role?: string;
            };
            const routeKey =
              parsedBody.role === "bank_ops_viewer" || loginCount === 2
                ? "login_bank_ops_viewer"
                : "login_bank_finance";
            const response = await bankLogin(
              new NextRequest(`${origin}${rawUrl}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: bodyText,
              }),
            );
            setShaHeader(response.headers, routeKey);
            res.writeHead(response.status, [
              ...[...response.headers]
                .filter(([name]) => name !== "set-cookie")
                .flat(),
              ...response.headers
                .getSetCookie()
                .flatMap((cookie) => ["set-cookie", cookie]),
            ]);
            res.end(Buffer.from(await response.arrayBuffer()));
            return;
          }

          // 2. Statements HTML page matching apps/bank-console-web/app/statements/page.tsx
          if (req.method === "GET" && url.pathname === "/statements") {
            const cookies = parseCookieHeader(cookieHeader);
            const session = resolveServerSessionRole(
              cookies[BANK_CONSOLE_SESSION_COOKIE],
              url.searchParams.get("role"),
            );
            const headers = new Headers({
              "content-type": "text/html; charset=utf-8",
            });
            setShaHeader(headers, "statements");

            let bodyHtml = "";
            if (!session.isAuthenticated) {
              bodyHtml = `<div data-drt-access-state="permission-denied">Denied</div>`;
            } else if (statementsMode === "permission_denied") {
              bodyHtml = `<div class="page-shell bank-statements-page" data-drt-access-state="permission-denied"><section class="callout-panel is-warning"><strong>Tenant Scope Mismatch</strong><p>Your authenticated bank session does not match the requested bank tenant. Cross-tenant statement access is denied.</p></section></div>`;
            } else if (statementsMode === "available") {
              const href = `/artifacts/statements/${defaultStatementId}.pdf?bank=${encodeURIComponent(session.bankCode || bankCode)}&amp;locale=en&amp;role=${encodeURIComponent(session.role)}`;
              bodyHtml = `<table><tr><td><a class="statement-link" data-drt-operation="bank-statement-download" href="${href}">Download</a></td></tr></table>`;
            } else if (statementsMode === "available_degraded") {
              const href = `/artifacts/statements/${defaultStatementId}.pdf?bank=${encodeURIComponent(session.bankCode || bankCode)}&amp;locale=en&amp;role=${encodeURIComponent(session.role)}`;
              bodyHtml = `<section class="callout-panel is-warning"><strong>API degraded</strong><p>Partially degraded: endpoints unavailable (program-usage).</p></section><table><tr><td><a class="statement-link" data-drt-operation="bank-statement-download" href="${href}">Download</a></td></tr></table>`;
            } else if (statementsMode === "degraded") {
              bodyHtml = `<section class="callout-panel is-warning"><strong>API degraded</strong><p>Partially degraded: endpoints unavailable (settlement-statements).</p></section><table><tr><td>No statements match the current filters.</td></tr></table>`;
            } else if (statementsMode === "unavailable") {
              bodyHtml = `<table><tr><td><span class="statement-link is-disabled" data-drt-artifact-state="unavailable">Unavailable</span></td></tr></table>`;
            } else if (statementsMode === "expired") {
              bodyHtml = `<table><tr><td><span class="statement-link is-disabled" data-drt-artifact-state="expired">Expired</span></td></tr></table>`;
            } else {
              bodyHtml = `<table><tr><td>No statements</td></tr></table>`;
            }
            res.writeHead(200, Object.fromEntries(headers.entries()));
            res.end(`<!doctype html><html><body>${bodyHtml}</body></html>`);
            return;
          }

          // 3. Statement artifact route matching apps/bank-console-web/app/artifacts/statements/[id]/route.ts
          if (
            req.method === "GET" &&
            url.pathname.startsWith("/artifacts/statements/")
          ) {
            const cookies = parseCookieHeader(cookieHeader);
            const requestedBank = url.searchParams.get("bank");
            const roleParam = url.searchParams.get("role");
            const session = resolveServerSessionRole(
              cookies[BANK_CONSOLE_SESSION_COOKIE],
              roleParam,
            );

            const rejectKind = session.isForged
              ? "reject_forged_session"
              : session.isTampered
                ? "reject_role_tampering"
                : "reject_bank_ops_viewer";

            if (
              !session.isAuthorizedForExport ||
              (session.bankCode &&
                requestedBank &&
                session.bankCode !== requestedBank)
            ) {
              const override = rejectOverride(rejectKind);
              const headers = new Headers({
                "content-type": "application/json",
                ...override?.headers,
              });
              setShaHeader(headers, rejectKind);
              const errorMessage = session.isForged
                ? "Invalid or forged session signature: server session cookie signature verification failed."
                : session.isTampered
                  ? "Role parameter tampering detected: client role parameter does not match authenticated server session identity."
                  : `Role ${session.role} is not authorized to export statements or download settlement artifacts.`;
              res.writeHead(
                override?.status ?? 403,
                Object.fromEntries(headers.entries()),
              );
              res.end(
                override?.body ??
                  JSON.stringify({
                    ok: false,
                    error: { code: "FORBIDDEN", message: errorMessage },
                  }),
              );
              return;
            }

            const signatureHeaders = createPdfSignatureHeaders(pdfBytes);
            const sha256 = sha256Hex(pdfBytes);
            const servedBytes = tamperPdfAfterSigning
              ? Buffer.from(
                  pdfBytes
                    .toString("utf-8")
                    .replace("STM-ACME-202606", "STM-ACME-TAMPER"),
                  "utf-8",
                )
              : pdfBytes;
            const headers = new Headers({
              "content-type": "application/pdf",
              "content-disposition": `attachment; filename="${defaultStatementId}.pdf"`,
              "content-length": String(servedBytes.byteLength),
              "x-drts-artifact-sha256": sha256,
              ...signatureHeaders,
            });
            setShaHeader(headers, "pdf_200");
            res.writeHead(200, Object.fromEntries(headers.entries()));
            res.end(servedBytes);
            return;
          }

          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: { code: "NOT_FOUND", message: "no route" },
            }),
          );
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
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    function baseEnv(
      overrides: Record<string, string> = {},
    ): Record<string, string> {
      return {
        CANDIDATE_SHA: candidateSha,
        WORKFLOW_SHA: workflowSha,
        SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: origin,
        SR_LIVE_DOC_ID_TOKEN_BANK_CHECK: idToken,
        SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH: pubKeyPath,
        SR_LIVE_DOC_BANK_CHECK_EVIDENCE: evidencePath,
        SR_LIVE_DOC_EXECUTION_LOG_PATH: logPath,
        GITHUB_OUTPUT: outputPath,
        GITHUB_ENV: envFilePath,
        ...overrides,
      };
    }

    function readReceipt() {
      return JSON.parse(readFileSync(evidencePath, "utf8"));
    }

    function readOutputs(): Record<string, string> {
      if (!existsSync(outputPath)) return {};
      return Object.fromEntries(
        readFileSync(outputPath, "utf8")
          .trimEnd()
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split(/=(.*)/s).slice(0, 2)),
      );
    }

    async function runInProcess(
      overrides: Record<string, string> = {},
      fetchImpl?: FetchLike,
    ): Promise<number> {
      vi.spyOn(console, "log").mockImplementation((...args) => {
        capturedLogs.push(args.map(String).join(" "));
      });
      vi.spyOn(console, "error").mockImplementation((...args) => {
        capturedErrors.push(args.map(String).join(" "));
      });
      return (await runSharedDevBankCheck({
        env: baseEnv(overrides),
        verifierScriptPath: VERIFIER_SCRIPT_PATH,
        ...(fetchImpl ? { fetchImpl } : {}),
      })) as number;
    }

    it("downloads a statement from /statements, verifies with unmodified verify_artifact.py, confirms 403 denials, and writes a separate non-official receipt", async () => {
      const code = await runInProcess();
      expect(code).toBe(0);

      // Every request carried the Google ID token.
      expect(requests.length).toBe(7);
      for (const req of requests) {
        expect(req.authorization).toBe(`Bearer ${idToken}`);
      }
      expect(
        requests.map((r) => `${r.method} ${r.path.split("?")[0]}`),
      ).toEqual([
        "POST /api/auth/login",
        "POST /api/auth/login",
        "GET /statements",
        `GET /artifacts/statements/${defaultStatementId}.pdf`,
        `GET /artifacts/statements/${defaultStatementId}.pdf`,
        `GET /artifacts/statements/${defaultStatementId}.pdf`,
        `GET /artifacts/statements/${defaultStatementId}.pdf`,
      ]);

      // Correct receipt contents.
      const expectedPubFp = createHash("sha256")
        .update(
          await import("node:crypto").then(({ createPublicKey }) =>
            createPublicKey(keyPair.publicKey).export({
              type: "spki",
              format: "der",
            }),
          ),
        )
        .digest("hex");

      const expectedVerifierSha256 = sha256Hex(
        readFileSync(VERIFIER_SCRIPT_PATH),
      );
      const receipt = readReceipt();
      expect(receipt).toMatchObject({
        mode: "shared_dev_bank_check",
        status: "passed",
        candidate_sha: candidateSha,
        workflow_sha: workflowSha,
        tool_sha: workflowSha,
        verify_artifact_path:
          "tests/unit/system-remediation/sr-bank-003/verify_artifact.py",
        verify_artifact_sha256: expectedVerifierSha256,
        bank_console_origin: origin,
        bank_code: bankCode,
        statement_id: defaultStatementId,
        statement_download_path: `/artifacts/statements/${defaultStatementId}.pdf`,
        pdf_sha256: sha256Hex(pdfBytes),
        pdf_byte_length: pdfBytes.byteLength,
        public_key_fingerprint: expectedPubFp,
        response_key_id: keyId,
        role_source: "dev_demo_login",
        official_acceptance_satisfied: false,
        missing_real_role_sessions: [
          "SR_LIVE_DOC_LIVE_SESSION_COOKIE",
          "SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER",
          "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
        ],
        missing_items: [],
        errors: [],
        verification: {
          verifier_script:
            "tests/unit/system-remediation/sr-bank-003/verify_artifact.py",
          verifier_script_sha256: expectedVerifierSha256,
          passed: true,
          exit_code: 0,
          hash_match: true,
          signature_status: "SIGNED",
          signature_verified: true,
        },
        rejections: {
          bank_ops_viewer: {
            passed: true,
            status: 403,
            error_code: "FORBIDDEN",
            candidate_sha: candidateSha,
            response_contains_file_content: false,
          },
          bank_ops_viewer_role_tampering: {
            passed: true,
            status: 403,
            error_code: "FORBIDDEN",
            candidate_sha: candidateSha,
            response_contains_file_content: false,
          },
          forged_session: {
            passed: true,
            status: 403,
            error_code: "FORBIDDEN",
            candidate_sha: candidateSha,
            response_contains_file_content: false,
          },
        },
      });
      expect(receipt.candidate_sha).not.toBe(receipt.tool_sha);
      expect(receipt.missing_for_official_acceptance).toEqual(
        expect.arrayContaining([
          "SR_LIVE_DOC_LIVE_SESSION_COOKIE",
          "SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER",
          "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
        ]),
      );
      expect(MISSING_REAL_ROLE_SESSIONS).toEqual([
        "SR_LIVE_DOC_LIVE_SESSION_COOKIE",
        "SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER",
        "SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT",
      ]);

      // Never writes GITHUB_ENV or any SR_LIVE_DOC_LIVE_SESSION_COOKIE* variable.
      expect(existsSync(envFilePath)).toBe(false);
      const outputs = readOutputs();
      expect(Object.keys(outputs).sort()).toEqual([
        "bank_finance",
        "bank_ops_viewer",
      ]);
      for (const key of Object.keys(outputs)) {
        expect(key).not.toContain("SR_LIVE_DOC_LIVE_SESSION_COOKIE");
      }
      for (const [role, rawCookie] of Object.entries(outputs)) {
        expect(verifySessionRole(decodeURIComponent(rawCookie))).toEqual({
          role,
          bankCode,
        });
      }
    });

    it("runs cleanly via the workflow's exact tsx CLI command with an explicit bank code", async () => {
      const cli = await runTsxCli(
        baseEnv({ SR_LIVE_DOC_LIVE_BANK_CODE: "acme" }),
      );
      expect(cli.stderr).toBe("");
      expect(cli.status).toBe(0);
      const receipt = readReceipt();
      expect(receipt.status).toBe("passed");
      expect(receipt.mode).toBe("shared_dev_bank_check");
      expect(receipt.role_source).toBe("dev_demo_login");
      expect(receipt.official_acceptance_satisfied).toBe(false);
      expect(receipt.statement_id).toBe(defaultStatementId);
      expect(cli.stdout).toContain("::add-mask::");
    });

    it("fails non-zero with concrete reason when the public key does not match the signing key", async () => {
      writeFileSync(pubKeyPath, wrongKeyPair.publicKey);
      const code = await runInProcess();
      expect(code).toBe(1);
      const receipt = readReceipt();
      expect(receipt.status).toBe("failed");
      expect(receipt.verification).toMatchObject({
        passed: false,
        hash_match: true,
        signature_verified: false,
      });
      expect(receipt.public_key_fingerprint).toBe(
        fingerprintPublicKeyPem(wrongKeyPair.publicKey),
      );
      expect(receipt.response_key_id).toBe(keyId);
      expect(receipt.errors.join(" ")).toMatch(/public key|signature/i);
    });

    it("fails non-zero with concrete reason when PDF bytes are tampered after signing", async () => {
      tamperPdfAfterSigning = true;
      const code = await runInProcess();
      expect(code).toBe(1);
      const receipt = readReceipt();
      expect(receipt.status).toBe("failed");
      expect(receipt.verification).toMatchObject({
        passed: false,
        hash_match: false,
        signature_status: "TAMPERED",
      });
      expect(receipt.errors.join(" ")).toMatch(/SHA-256|tamper|hash/i);
    });

    it("fails non-zero with concrete reason when the PDF is UNSIGNED", async () => {
      vi.stubEnv("BANK_ARTIFACT_SIGNING_PRIVATE_KEY", "");
      vi.stubEnv("BANK_ARTIFACT_SIGNING_KEY_ID", "");
      const code = await runInProcess();
      expect(code).toBe(1);
      const receipt = readReceipt();
      expect(receipt.status).toBe("failed");
      expect(receipt.verification).toMatchObject({
        passed: false,
        signature_status: "UNSIGNED",
      });
      expect(receipt.errors.join(" ")).toContain("UNSIGNED");
    });

    it.each([
      ["missing public key file", () => rmSync(pubKeyPath)],
      ["empty public key file", () => writeFileSync(pubKeyPath, "   \n")],
      ["corrupt public key PEM", () => writeFileSync(pubKeyPath, "not a pem")],
    ])("fails non-zero before HTTP requests on %s", async (_label, mutate) => {
      mutate();
      const code = await runInProcess();
      expect(code).toBe(1);
      expect(requests).toEqual([]);
      const receipt = readReceipt();
      expect(receipt.status).toBe("failed");
      expect(receipt.missing_items.length).toBeGreaterThan(0);
      expect(receipt.errors.join(" ")).toMatch(/public key/i);
    });

    it.each([
      [
        "empty statements table",
        "empty",
        /No downloadable statement link found on \/statements for bank "acme"\. Refusing to create data\./,
      ],
      [
        "only unavailable statements",
        "unavailable",
        /No downloadable statement link found on \/statements for bank "acme" \(1 unavailable\)\. Refusing to create data\./,
      ],
      [
        "only expired statements",
        "expired",
        /No downloadable statement link found on \/statements for bank "acme" \(1 expired\)\. Refusing to create data\./,
      ],
    ] as const)(
      "fails non-zero and lists missing items when /statements has %s",
      async (_label, mode, expectedMessage) => {
        statementsMode = mode;
        const code = await runInProcess();
        expect(code).toBe(1);
        const receipt = readReceipt();
        expect(receipt.status).toBe("failed");
        expect(receipt.statement_id).toBeNull();
        expect(receipt.missing_items).toEqual([
          `available_signed_statement_pdf (${bankCode})`,
        ]);
        expect(receipt.errors.join(" ")).toMatch(expectedMessage);
        // Only GET /statements + the 2 login POSTs were made; no data creation.
        expect(
          requests.map((r) => `${r.method} ${r.path.split("?")[0]}`),
        ).toEqual([
          "POST /api/auth/login",
          "POST /api/auth/login",
          "GET /statements",
        ]);
      },
    );

    it("fails non-zero with upstream-API reason (not missing statement) when /statements is degraded", async () => {
      statementsMode = "degraded";
      const code = await runInProcess();
      expect(code).toBe(1);
      const receipt = readReceipt();
      expect(receipt.status).toBe("failed");
      expect(receipt.statement_id).toBeNull();
      expect(receipt.missing_items).toEqual([]);
      const errorText = receipt.errors.join(" ");
      expect(errorText).toMatch(/upstream API unavailable/i);
      expect(errorText).toMatch(
        /Partially degraded: endpoints unavailable \(settlement-statements\)/i,
      );
      expect(errorText).not.toMatch(
        /No downloadable statement link found|Refusing to create data/i,
      );
      expect(
        requests.map((r) => `${r.method} ${r.path.split("?")[0]}`),
      ).toEqual([
        "POST /api/auth/login",
        "POST /api/auth/login",
        "GET /statements",
      ]);
    });

    it("fails non-zero with permission-denied reason (not missing statement) when /statements denies access", async () => {
      statementsMode = "permission_denied";
      const code = await runInProcess();
      expect(code).toBe(1);
      const receipt = readReceipt();
      expect(receipt.status).toBe("failed");
      expect(receipt.statement_id).toBeNull();
      expect(receipt.missing_items).toEqual([]);
      const errorText = receipt.errors.join(" ");
      expect(errorText).toMatch(/permission-denied/i);
      expect(errorText).toMatch(/unknown bank code or tenant scope mismatch/i);
      expect(errorText).not.toMatch(
        /No downloadable statement link found|Refusing to create data/i,
      );
      expect(
        requests.map((r) => `${r.method} ${r.path.split("?")[0]}`),
      ).toEqual([
        "POST /api/auth/login",
        "POST /api/auth/login",
        "GET /statements",
      ]);
    });

    it("does not fail early on degraded banner when /statements still exposes a downloadable link", async () => {
      statementsMode = "available_degraded";
      const code = await runInProcess();
      expect(code).toBe(0);
      const receipt = readReceipt();
      expect(receipt.status).toBe("passed");
      expect(receipt.statement_id).toBe(defaultStatementId);
    });

    it("detects degraded banner split by React SSR comments without reporting MissingStatementError", () => {
      let caught: unknown;
      try {
        discoverStatementDownloadLink(
          `<section class="callout-panel is-warning"><strong>API degraded</strong><p>Partially degraded: endpoints unavailable (<!-- -->settlement-statements<!-- -->).</p></section><table><tr><td>No statements match the current filters.</td></tr></table>`,
          "acme",
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).name).not.toBe("MissingStatementError");
      expect((caught as Error).message).toMatch(/upstream API unavailable/i);
      expect((caught as Error).message).toMatch(/settlement-statements/i);
    });

    it.each(["http://bank.example.invalid", "http://127.0.0.1.evil.example"])(
      "rejects non-loopback http origin %s before sending any HTTP request or token",
      async (badOrigin) => {
        const fetchSpy = vi.fn<FetchLike>();
        const code = await runInProcess(
          { SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: badOrigin },
          fetchSpy,
        );
        expect(code).toBe(1);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(requests).toEqual([]);
        const receipt = readReceipt();
        expect(receipt.status).toBe("failed");
        expect(receipt.errors.join(" ")).toMatch(/https origin/i);
      },
    );

    it("fails non-zero when live_target_origin is also set", async () => {
      const code = await runInProcess({
        SR_LIVE_DOC_LIVE_TARGET_ORIGIN: origin,
      });
      expect(code).toBe(1);
      expect(requests).toEqual([]);
      expect(readReceipt().errors.join(" ")).toMatch(
        /mutually exclusive|live_target_origin/i,
      );
    });

    it("fails non-zero when demo login is disabled on the bank console", async () => {
      vi.stubEnv("BANK_CONSOLE_DEMO_LOGIN", "false");
      const code = await runInProcess();
      expect(code).toBe(1);
      expect(readReceipt().errors.join(" ")).toMatch(/HTTP 403|FORBIDDEN/);
    });

    it("rejects external or malformed statement links in /statements HTML", () => {
      expect(() =>
        discoverStatementDownloadLink(
          `<a data-drt-operation="bank-statement-download" href="https://evil.example/artifacts/statements/STM-1.pdf?bank=acme">x</a>`,
          "acme",
        ),
      ).toThrow(/relative|statement/i);
      expect(() =>
        discoverStatementDownloadLink(
          `<a data-drt-operation="bank-statement-download" href="/artifacts/statements/STM-1.pdf?bank=contoso">x</a>`,
          "acme",
        ),
      ).toThrow(/bank/i);
    });

    it.each([
      [
        "bank_ops_viewer gets 200 PDF",
        "reject_bank_ops_viewer",
        {
          status: 200,
          headers: { "content-type": "application/pdf" },
          body: pdfBytes,
        },
      ],
      [
        "bank_ops_viewer gets 403 with PDF bytes",
        "reject_bank_ops_viewer",
        {
          status: 403,
          headers: { "content-type": "application/json" },
          body: pdfBytes,
        },
      ],
      [
        "bank_ops_viewer gets 403 with attachment disposition",
        "reject_bank_ops_viewer",
        {
          status: 403,
          headers: {
            "content-type": "application/json",
            "content-disposition": 'attachment; filename="statement.pdf"',
          },
          body: JSON.stringify({
            ok: false,
            error: {
              code: "FORBIDDEN",
              message:
                "Role bank_ops_viewer is not authorized to export statements.",
            },
          }),
        },
      ],
      [
        "bank_ops_viewer role tampering lacks tampering message",
        "reject_role_tampering",
        {
          status: 403,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            error: {
              code: "FORBIDDEN",
              message:
                "Role bank_ops_viewer is not authorized to export statements.",
            },
          }),
        },
      ],
      [
        "forged session gets 200 PDF",
        "reject_forged_session",
        {
          status: 200,
          headers: { "content-type": "application/pdf" },
          body: pdfBytes,
        },
      ],
      [
        "forged session gets 403 with PDF bytes",
        "reject_forged_session",
        {
          status: 403,
          headers: { "content-type": "application/json" },
          body: pdfBytes,
        },
      ],
      [
        "bank_ops_viewer gets 403 FORBIDDEN for another reason (Tenant scope mismatch)",
        "reject_bank_ops_viewer",
        {
          status: 403,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            error: {
              code: "FORBIDDEN",
              message:
                "Tenant scope mismatch: authenticated session does not match requested bank tenant.",
            },
          }),
        },
      ],
      [
        "forged session gets 403 FORBIDDEN for another reason (Tenant scope mismatch)",
        "reject_forged_session",
        {
          status: 403,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            error: {
              code: "FORBIDDEN",
              message:
                "Tenant scope mismatch: authenticated session does not match requested bank tenant.",
            },
          }),
        },
      ],
    ] as const)("fails non-zero when %s", async (_label, kind, override) => {
      rejectOverride = (current) => (current === kind ? override : undefined);
      const code = await runInProcess();
      expect(code).toBe(1);
      const receipt = readReceipt();
      expect(receipt.status).toBe("failed");
      expect(receipt.errors.length).toBeGreaterThan(0);
    });

    it.each([
      "login_bank_finance",
      "login_bank_ops_viewer",
      "statements",
      "pdf_200",
      "reject_bank_ops_viewer",
      "reject_role_tampering",
      "reject_forged_session",
    ] as const)(
      "fails non-zero when x-drts-candidate-sha mismatches on %s",
      async (routeKey) => {
        shaOverride = (current) =>
          current === routeKey ? "f".repeat(40) : undefined;
        const code = await runInProcess();
        expect(code).toBe(1);
        const receipt = readReceipt();
        expect(receipt.status).toBe("failed");
        expect(receipt.errors.join(" ")).toMatch(
          /x-drts-candidate-sha|version/i,
        );
      },
    );

    it.each([
      "statements",
      "pdf_200",
      "reject_bank_ops_viewer",
      "reject_forged_session",
    ] as const)(
      "fails non-zero when x-drts-candidate-sha is missing on %s",
      async (routeKey) => {
        shaOverride = (current) => (current === routeKey ? null : undefined);
        const code = await runInProcess();
        expect(code).toBe(1);
        const receipt = readReceipt();
        expect(receipt.status).toBe("failed");
        expect(receipt.errors.join(" ")).toMatch(
          /x-drts-candidate-sha|version/i,
        );
      },
    );

    it.each(["statements", "pdf_200"] as const)(
      "fails non-zero when x-drts-candidate-sha reports tool workflow_sha instead of candidate_sha on %s",
      async (routeKey) => {
        shaOverride = (current) =>
          current === routeKey ? workflowSha : undefined;
        const code = await runInProcess();
        expect(code).toBe(1);
        const receipt = readReceipt();
        expect(receipt.status).toBe("failed");
        expect(receipt.candidate_sha).toBe(candidateSha);
        expect(receipt.tool_sha).toBe(workflowSha);
        expect(receipt.errors.join(" ")).toMatch(/x-drts-candidate-sha/);
      },
    );

    it.each([
      ["empty WORKFLOW_SHA", ""],
      ["invalid WORKFLOW_SHA", "not-a-sha"],
    ])("fails non-zero before HTTP requests on %s", async (_label, badSha) => {
      const code = await runInProcess({ WORKFLOW_SHA: badSha });
      expect(code).toBe(1);
      expect(requests).toEqual([]);
      const receipt = readReceipt();
      expect(receipt.status).toBe("failed");
      expect(receipt.errors.join(" ")).toMatch(/WORKFLOW_SHA/);
    });

    it("fails non-zero before HTTP requests when verify_artifact.py is missing", async () => {
      vi.spyOn(console, "log").mockImplementation((...args) => {
        capturedLogs.push(args.map(String).join(" "));
      });
      vi.spyOn(console, "error").mockImplementation((...args) => {
        capturedErrors.push(args.map(String).join(" "));
      });
      const code = (await runSharedDevBankCheck({
        env: baseEnv(),
        verifierScriptPath: join(root, "missing-verify_artifact.py"),
      })) as number;
      expect(code).toBe(1);
      expect(requests).toEqual([]);
      const receipt = readReceipt();
      expect(receipt.status).toBe("failed");
      expect(receipt.verify_artifact_sha256).toBeNull();
      expect(receipt.missing_items).toEqual(["verify_artifact.py"]);
      expect(receipt.errors.join(" ")).toMatch(/verify_artifact\.py/);
    });

    it("masks all 6 cookie forms, keeps secrets out of logs and receipts, and passes a redaction counterexample test", async () => {
      const code = await runInProcess();
      expect(code).toBe(0);

      const outputs = readOutputs();
      const roles = ["bank_finance", "bank_ops_viewer"] as const;
      const cookieForms = roles.flatMap((role) => {
        const decoded = decodeURIComponent(outputs[role]!);
        return [
          encodeURIComponent(decoded),
          decoded,
          decoded.slice(decoded.lastIndexOf(".") + 1),
        ];
      });
      expect(new Set(cookieForms).size).toBe(6);

      // Every cookie form is emitted as ::add-mask:: (with %25 unescaped by GitHub).
      const masked = capturedLogs
        .filter((line) => line.startsWith("::add-mask::"))
        .map((line) =>
          line.slice("::add-mask::".length).replaceAll("%25", "%"),
        );
      expect(new Set(masked)).toEqual(new Set(cookieForms));

      // Non-mask stdout, stderr, execution-log.txt, and shared-dev-bank-check.json
      // contain none of the 6 cookie forms or the Google ID token.
      const nonMaskLogs = capturedLogs
        .filter((line) => !line.startsWith("::add-mask::"))
        .join("\n");
      const stderrText = capturedErrors.join("\n");
      const execLog = readFileSync(logPath, "utf8");
      const receiptText = readFileSync(evidencePath, "utf8");
      for (const secret of [...cookieForms, idToken]) {
        expect(nonMaskLogs).not.toContain(secret);
        expect(stderrText).not.toContain(secret);
        expect(execLog).not.toContain(secret);
        expect(receiptText).not.toContain(secret);
      }

      // Counterexample test: plant all 6 cookie forms + non-JWT ID token into
      // every artifact file, verify Record run status WITHOUT bank-check redaction
      // env leaves them exposed (non-vacuous), then WITH the workflow's bank-check
      // redaction env removes every occurrence from every uploaded file.
      const planted = [...cookieForms, idToken]
        .map((secret) => `leak ${secret} end`)
        .join("\n");
      const evidenceDir = join(root, ".artifacts/live-document-acceptance");
      const allFiles = [
        "execution-log.txt",
        "test-report.json",
        "evidence-runner-record.json",
        "shared-dev-artifact-roundtrip.json",
        "tenant-session.json",
        "bank-login.json",
        "shared-dev-bank-check.json",
      ];

      const statusStep = findStep("Record run status");
      const writePlanted = () => {
        writeFileSync(join(evidenceDir, "execution-log.txt"), planted);
        for (const name of allFiles.slice(1)) {
          writeFileSync(
            join(evidenceDir, name),
            JSON.stringify({ status: "passed", note: planted }),
          );
        }
      };

      // Counterexample (without redaction env): leaks survive.
      writePlanted();
      const unredactedRun = await runBashStep(
        statusStep.run!,
        {
          CANDIDATE_SHA: candidateSha,
          WORKFLOW_SHA: workflowSha,
          INSTALL_OUTCOME: "success",
          HARNESS_OUTCOME: "success",
          GATE_OUTCOME: "success",
          TENANT_SESSION_OUTCOME: "skipped",
          TENANT_SESSION_REVOKE_OUTCOME: "skipped",
          SHARED_DEV_ROUNDTRIP_ENABLED: "false",
          SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
          SHARED_DEV_BANK_CHECK_ENABLED: "true",
          SHARED_DEV_BANK_CHECK_OUTCOME: "success",
          LIVE_TARGET_SUPPLIED: "false",
        },
        root,
      );
      expect(unredactedRun.status).toBe(0);
      expect(
        readFileSync(join(evidenceDir, "shared-dev-bank-check.json"), "utf8"),
      ).toContain(idToken);
      expect(
        readFileSync(join(evidenceDir, "shared-dev-bank-check.json"), "utf8"),
      ).toContain(cookieForms[0]!);

      // With workflow's bank-check redaction env: zero secrets survive anywhere.
      writePlanted();
      const redactedRun = await runBashStep(
        statusStep.run!,
        {
          CANDIDATE_SHA: candidateSha,
          WORKFLOW_SHA: workflowSha,
          INSTALL_OUTCOME: "success",
          HARNESS_OUTCOME: "success",
          GATE_OUTCOME: "success",
          TENANT_SESSION_OUTCOME: "skipped",
          TENANT_SESSION_REVOKE_OUTCOME: "skipped",
          SHARED_DEV_ROUNDTRIP_ENABLED: "false",
          SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
          SHARED_DEV_BANK_CHECK_ENABLED: "true",
          SHARED_DEV_BANK_CHECK_OUTCOME: "success",
          LIVE_TARGET_SUPPLIED: "false",
          SR_LIVE_DOC_ID_TOKEN_BANK_CHECK: idToken,
          SR_LIVE_DOC_BANK_CHECK_SESSION_FINANCE: outputs.bank_finance!,
          SR_LIVE_DOC_BANK_CHECK_SESSION_VIEWER: outputs.bank_ops_viewer!,
        },
        root,
      );
      expect(redactedRun.stderr).toBe("");
      expect(redactedRun.status).toBe(0);

      for (const name of readdirSync(evidenceDir)) {
        const content = readFileSync(join(evidenceDir, name), "utf8");
        for (const secret of [...cookieForms, idToken]) {
          expect(content, name).not.toContain(secret);
        }
        if (allFiles.includes(name)) {
          expect(content.match(/leak \[REDACTED\] end/g), name).toHaveLength(7);
        }
      }
      expect(
        JSON.parse(readFileSync(join(evidenceDir, "run-status.json"), "utf8")),
      ).toMatchObject({
        mode: "shared_dev_bank_check",
        status: "passed",
        shared_dev_bank_check_enabled: true,
        shared_dev_bank_check_outcome: "success",
        shared_dev_bank_check_status: "passed",
        shared_dev_bank_check_evidence_present: true,
      });
    });
  },
);
