import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT_PATH = path.resolve(
  __dirname,
  "../../operations/verification/verify-tenant-google-login-entry.mjs",
);

const FULL_SHA_A = "1e57a54869ea6a17f5418d46a9ce986a2087b65e";
const FULL_SHA_B = "b90c9cad6e4d299473698878223e8474c25d3623";
const TENANT_ORIGIN = "https://tenant.example.test";
const ENTERPRISE_ORIGIN = "https://dispatch.example.test";

const CANARY_STATE_TENANT = "STATE_CANARY_TENANT_9f8e7d6c5b4a3210";
const CANARY_NONCE_TENANT = "NONCE_CANARY_TENANT_1a2b3c4d5e6f7890";
const CANARY_CHALLENGE_TENANT =
  "CHALLENGE_TENANT_0123456789abcdefghijklmnopqrstuvwxyz";
const CANARY_COOKIE_TENANT = "COOKIE_ENVELOPE_TENANT_secret_payload.hmacsig123";

const CANARY_STATE_ENTERPRISE = "STATE_CANARY_ENT_112233445566778899";
const CANARY_NONCE_ENTERPRISE = "NONCE_CANARY_ENT_998877665544332211";
const CANARY_CHALLENGE_ENTERPRISE =
  "CHALLENGE_ENT_0123456789abcdefghijklmnopqrstuvwxyzABC";
const CANARY_COOKIE_ENTERPRISE =
  "COOKIE_ENVELOPE_ENT_secret_payload.hmacsig456";

const CANARY_CLIENT_ID = "123456789-canaryclientid.apps.googleusercontent.com";

interface FetchRecord {
  url: string;
  method: string;
  redirect: string;
  headers: Record<string, string>;
}

interface CallbackProbe {
  status: number | null;
  sessionCookieIssued: boolean;
  locationOrigin: string | null;
  locationPathname: string | null;
  errorParam: string | null;
  passed: boolean;
}

interface EntryReport {
  key: "tenant" | "enterprise";
  origin: string;
  expectedRedirectUri: string;
  expectedFailurePath: string;
  passed: boolean;
  beforeSha: string | null;
  loginSha: string | null;
  afterSha: string | null;
  login: {
    passed: boolean;
    checks: Record<string, boolean>;
    errors: string[];
    status: number | null;
    cacheControl: string | null;
    locationOrigin: string | null;
    locationPathname: string | null;
    responseType: string | null;
    scopeTokens: string[];
    codeChallengeMethod: string | null;
    redirectUri: string | null;
    clientIdPresent: boolean;
    codeChallengePresent: boolean;
    noncePresent: boolean;
    statePresent: boolean;
    stateCookie: {
      present: boolean;
      name: string;
      httpOnly: boolean;
      secure: boolean;
      sameSite: string | null;
      path: string | null;
    };
    sessionCookieIssued: boolean;
  };
  callbackNegatives: {
    passed: boolean;
    errors: string[];
    missingCode: CallbackProbe;
    missingCookie: CallbackProbe;
    stateMismatch: CallbackProbe;
  };
  googleAuthorization: {
    skipped: boolean;
    verdict: "accepted" | "rejected" | "indeterminate";
    reason: string;
    rejectedRedirectUri: string | null;
    passed: boolean;
    finalStatus: number | null;
    finalHost: string | null;
    finalPathname: string | null;
    hops: Array<{
      hop: number;
      status: number;
      host: string;
      pathname: string;
      nextHost: string | null;
      nextPathname: string | null;
    }>;
    errors: string[];
  };
}

interface VerificationReport {
  tool: string;
  startedAt: string;
  finishedAt: string;
  readOnly: boolean;
  ok: boolean;
  deploymentSha: {
    verifiedSha: string | null;
    consistent: boolean;
    invalidatedDueToShaDrift: boolean;
    before: Record<
      "tenant" | "enterprise",
      { sha: string | null; validFullSha: boolean }
    >;
    after: Record<
      "tenant" | "enterprise",
      { sha: string | null; validFullSha: boolean }
    >;
  };
  entries: {
    tenant: EntryReport;
    enterprise: EntryReport;
  };
  errors: string[];
  redaction: {
    sensitiveValuesChecked: number;
    rawSecretsIncluded: boolean;
  };
}

interface VerifierModule {
  verifyTenantGoogleLoginEntries: (options: {
    tenantOrigin?: string;
    enterpriseOrigin?: string;
    timeoutMs?: number;
    maxGoogleHops?: number;
    fetchImpl?: typeof fetch;
  }) => Promise<{ report: VerificationReport; sensitiveValues: Set<string> }>;
  classifyGoogleAuthResponse: (input: {
    finalUrl: URL | string;
    finalStatus: number;
    bodyText?: string;
    expectedRedirectUri?: string | null;
  }) => {
    verdict: "accepted" | "rejected" | "indeterminate";
    reason: string;
    rejectedRedirectUri: string | null;
    passed: boolean;
  };
  runCli: (
    argv: string[],
    options?: {
      fetchImpl?: typeof fetch;
      env?: NodeJS.ProcessEnv;
      stdout?: (text: string) => void;
      stderr?: (text: string) => void;
    },
  ) => Promise<number>;
}

async function loadVerifier(): Promise<VerifierModule> {
  return (await import(pathToFileURL(SCRIPT_PATH).href)) as VerifierModule;
}

function buildGoogleAuthUrl(
  origin: string,
  {
    host = "https://accounts.google.com",
    pathname = "/o/oauth2/v2/auth",
    responseType = "code",
    scope = "openid profile email",
    codeChallengeMethod = "S256" as string | null,
    codeChallenge = origin === TENANT_ORIGIN
      ? CANARY_CHALLENGE_TENANT
      : CANARY_CHALLENGE_ENTERPRISE,
    nonce = origin === TENANT_ORIGIN
      ? CANARY_NONCE_TENANT
      : CANARY_NONCE_ENTERPRISE,
    state = origin === TENANT_ORIGIN
      ? CANARY_STATE_TENANT
      : CANARY_STATE_ENTERPRISE,
    redirectUri = `${origin}/api/auth/tenant/callback`,
    clientId = CANARY_CLIENT_ID,
  } = {},
): string {
  const url = new URL(`${host}${pathname}`);
  if (responseType !== null)
    url.searchParams.set("response_type", responseType);
  if (clientId !== null) url.searchParams.set("client_id", clientId);
  if (scope !== null) url.searchParams.set("scope", scope);
  if (state !== null) url.searchParams.set("state", state);
  if (nonce !== null) url.searchParams.set("nonce", nonce);
  if (codeChallenge !== null)
    url.searchParams.set("code_challenge", codeChallenge);
  if (codeChallengeMethod !== null) {
    url.searchParams.set("code_challenge_method", codeChallengeMethod);
  }
  if (redirectUri !== null) url.searchParams.set("redirect_uri", redirectUri);
  return url.toString();
}

function makeResponse(
  status: number,
  body: string,
  headersInit: Record<string, string | string[]> = {},
): Response {
  const headers = new Headers();
  for (const [k, v] of Object.entries(headersInit)) {
    if (Array.isArray(v)) {
      for (const item of v) {
        headers.append(k, item);
      }
    } else {
      headers.set(k, v);
    }
  }
  return new Response(body, { status, headers });
}

interface MockBehavior {
  tenantShaBefore?: string | null;
  tenantShaAfter?: string | null;
  enterpriseShaBefore?: string | null;
  enterpriseShaAfter?: string | null;
  tenantLoginOverride?: () => Response;
  enterpriseLoginOverride?: () => Response;
  callbackOverride?: (
    origin: string,
    url: URL,
    cookie: string,
  ) => Response | null;
  googleOverride?: (url: URL) => Response | null;
}

function createMockFetch(behavior: MockBehavior = {}) {
  const records: FetchRecord[] = [];
  const rootCalls = { tenant: 0, enterprise: 0 };

  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(urlStr);
    const hdrs: Record<string, string> = {};
    if (
      init?.headers &&
      !(init.headers instanceof Headers) &&
      !Array.isArray(init.headers)
    ) {
      for (const [k, v] of Object.entries(init.headers)) {
        hdrs[k.toLowerCase()] = String(v);
      }
    }
    records.push({
      url: urlStr,
      method: init?.method ?? "GET",
      redirect: init?.redirect ?? "follow",
      headers: hdrs,
    });

    // Portal root for x-drts-candidate-sha
    if (
      (url.origin === TENANT_ORIGIN || url.origin === ENTERPRISE_ORIGIN) &&
      url.pathname === "/"
    ) {
      const isTenant = url.origin === TENANT_ORIGIN;
      const count = isTenant ? ++rootCalls.tenant : ++rootCalls.enterprise;
      const rawSha = isTenant
        ? count === 1
          ? behavior.tenantShaBefore !== undefined
            ? behavior.tenantShaBefore
            : FULL_SHA_A
          : behavior.tenantShaAfter !== undefined
            ? behavior.tenantShaAfter
            : FULL_SHA_A
        : count === 1
          ? behavior.enterpriseShaBefore !== undefined
            ? behavior.enterpriseShaBefore
            : FULL_SHA_A
          : behavior.enterpriseShaAfter !== undefined
            ? behavior.enterpriseShaAfter
            : FULL_SHA_A;
      const headers: Record<string, string> = {};
      if (rawSha !== null) {
        headers["x-drts-candidate-sha"] = rawSha;
      }
      return makeResponse(200, "ok", headers);
    }

    // Login initiation
    if (
      (url.origin === TENANT_ORIGIN || url.origin === ENTERPRISE_ORIGIN) &&
      url.pathname === "/api/auth/tenant/login"
    ) {
      const isTenant = url.origin === TENANT_ORIGIN;
      if (isTenant && behavior.tenantLoginOverride) {
        return behavior.tenantLoginOverride();
      }
      if (!isTenant && behavior.enterpriseLoginOverride) {
        return behavior.enterpriseLoginOverride();
      }
      const cookieVal = isTenant
        ? CANARY_COOKIE_TENANT
        : CANARY_COOKIE_ENTERPRISE;
      return makeResponse(307, "", {
        location: buildGoogleAuthUrl(url.origin),
        "cache-control": "no-store",
        "x-drts-candidate-sha": FULL_SHA_A,
        "set-cookie": `drts_tenant_oidc_state=${cookieVal}; Path=/api/auth; Max-Age=600; Secure; HttpOnly; SameSite=lax`,
      });
    }

    // Callback negatives
    if (
      (url.origin === TENANT_ORIGIN || url.origin === ENTERPRISE_ORIGIN) &&
      url.pathname === "/api/auth/tenant/callback"
    ) {
      const cookie = hdrs.cookie ?? "";
      if (behavior.callbackOverride) {
        const overridden = behavior.callbackOverride(url.origin, url, cookie);
        if (overridden) return overridden;
      }
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = !code
        ? "AUTH_LOGIN_FAILED"
        : !state || !cookie.includes("drts_tenant_oidc_state=")
          ? "AUTH_STATE_EXPIRED"
          : "AUTH_STATE_MISMATCH";
      const failurePath =
        url.origin === TENANT_ORIGIN ? "/login" : "/auth-required";
      return makeResponse(307, "", {
        location: `${url.origin}${failurePath}?error=${error}`,
        "set-cookie":
          "drts_tenant_oidc_state=; Path=/api/auth; Max-Age=0; Secure; HttpOnly; SameSite=lax",
      });
    }

    // Google authorization endpoint
    if (url.hostname === "accounts.google.com") {
      if (behavior.googleOverride) {
        const overridden = behavior.googleOverride(url);
        if (overridden) return overridden;
      }
      if (url.pathname === "/o/oauth2/v2/auth") {
        const next = new URL(
          "https://accounts.google.com/v3/signin/identifier",
        );
        next.searchParams.set("flowName", "GeneralOAuthFlow");
        next.searchParams.set("state", url.searchParams.get("state") ?? "");
        next.searchParams.set("nonce", url.searchParams.get("nonce") ?? "");
        return makeResponse(302, "", { location: next.toString() });
      }
      if (url.pathname === "/v3/signin/identifier") {
        return makeResponse(
          200,
          "<!doctype html><html><head><title>Sign in - Google Accounts</title></head><body>flowName=GeneralOAuthFlow</body></html>",
        );
      }
    }

    throw new Error(`Unexpected fetch to ${urlStr}`);
  };

  return { fetchImpl: fetchImpl as unknown as typeof fetch, records };
}

function assertZeroCanaryLeak(output: string) {
  const canaries = [
    CANARY_STATE_TENANT,
    CANARY_NONCE_TENANT,
    CANARY_CHALLENGE_TENANT,
    CANARY_COOKIE_TENANT,
    CANARY_STATE_ENTERPRISE,
    CANARY_NONCE_ENTERPRISE,
    CANARY_CHALLENGE_ENTERPRISE,
    CANARY_COOKIE_ENTERPRISE,
    CANARY_CLIENT_ID,
  ];
  for (const secret of canaries) {
    expect(output).not.toContain(secret);
    expect(output).not.toContain(encodeURIComponent(secret));
  }
  expect(output).not.toMatch(/drts_tenant_oidc_state=[^\s"'`;,]+/);
  expect(output).not.toMatch(/drts_tenant_session=[^\s"'`;,]+/);
}

async function runSubprocess(
  args: string[],
  timeoutMs = 15000,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Subprocess timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local test server");
  }
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const tempDirs: string[] = [];
const openClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (openClosers.length > 0) {
    const close = openClosers.pop();
    if (close) await close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("verify-tenant-google-login-entry.mjs", () => {
  it("passes happy path with GET-only manual redirects and zero secret leakage", async () => {
    const { runCli } = await loadVerifier();
    const { fetchImpl, records } = createMockFetch();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entry-oidc-test-"));
    tempDirs.push(dir);
    const outPath = path.join(dir, "receipt.json");

    let stdoutBuf = "";
    let stderrBuf = "";
    const code = await runCli(
      [
        "--tenant-origin",
        TENANT_ORIGIN,
        "--enterprise-origin",
        ENTERPRISE_ORIGIN,
        "--json",
        "--out",
        outPath,
      ],
      {
        fetchImpl,
        stdout: (t) => {
          stdoutBuf += t;
        },
        stderr: (t) => {
          stderrBuf += t;
        },
      },
    );

    expect(stderrBuf).toBe("");
    expect(code).toBe(0);

    const parsed = JSON.parse(stdoutBuf) as VerificationReport;
    const written = fs.readFileSync(outPath, "utf8");
    expect(JSON.parse(written)).toEqual(parsed);

    expect(parsed.ok).toBe(true);
    expect(parsed.readOnly).toBe(true);
    expect(parsed.deploymentSha.verifiedSha).toBe(FULL_SHA_A);
    expect(parsed.deploymentSha.consistent).toBe(true);
    expect(parsed.deploymentSha.invalidatedDueToShaDrift).toBe(false);

    expect(parsed.entries.tenant.passed).toBe(true);
    expect(parsed.entries.tenant.login.codeChallengeMethod).toBe("S256");
    expect(parsed.entries.tenant.login.redirectUri).toBe(
      `${TENANT_ORIGIN}/api/auth/tenant/callback`,
    );
    expect(parsed.entries.tenant.callbackNegatives).toMatchObject({
      missingCode: {
        status: 307,
        locationOrigin: TENANT_ORIGIN,
        locationPathname: "/login",
        errorParam: "AUTH_LOGIN_FAILED",
      },
      missingCookie: {
        status: 307,
        locationOrigin: TENANT_ORIGIN,
        locationPathname: "/login",
        errorParam: "AUTH_STATE_EXPIRED",
      },
      stateMismatch: {
        status: 307,
        locationOrigin: TENANT_ORIGIN,
        locationPathname: "/login",
        errorParam: "AUTH_STATE_MISMATCH",
      },
    });
    expect(parsed.entries.tenant.googleAuthorization.verdict).toBe("accepted");

    expect(parsed.entries.enterprise.passed).toBe(true);
    expect(parsed.entries.enterprise.login.redirectUri).toBe(
      `${ENTERPRISE_ORIGIN}/api/auth/tenant/callback`,
    );
    for (const probe of ["missingCode", "missingCookie", "stateMismatch"])
      expect(
        parsed.entries.enterprise.callbackNegatives[
          probe as "missingCode" | "missingCookie" | "stateMismatch"
        ],
      ).toMatchObject({
        locationOrigin: ENTERPRISE_ORIGIN,
        locationPathname: "/auth-required",
      });
    expect(parsed.entries.enterprise.googleAuthorization.verdict).toBe(
      "accepted",
    );

    expect(records.length).toBeGreaterThan(0);
    for (const rec of records) {
      expect(rec.method).toBe("GET");
      expect(rec.redirect).toBe("manual");
    }

    assertZeroCanaryLeak(stdoutBuf);
    assertZeroCanaryLeak(written);
  });

  it("exits non-zero when login entry returns HTTP 200 (real CLI subprocess)", async () => {
    const server = await startLocalServer((req, res) => {
      res.setHeader("x-drts-candidate-sha", FULL_SHA_A);
      if (req.url === "/") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      if (req.url?.startsWith("/api/auth/tenant/login")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>login page</body></html>");
        return;
      }
      if (req.url?.startsWith("/api/auth/tenant/callback")) {
        res.writeHead(400);
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    openClosers.push(server.close);

    const result = await runSubprocess([
      SCRIPT_PATH,
      "--tenant-origin",
      server.origin,
      "--enterprise-origin",
      server.origin,
      "--json",
    ]);

    expect(result.status).not.toBe(0);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout) as VerificationReport;
    expect(report.ok).toBe(false);
    expect(report.entries.tenant.login.checks.redirectStatus).toBe(false);
    expect(report.entries.tenant.googleAuthorization.skipped).toBe(true);
  });

  it("exits non-zero when login redirects to another domain or lookalike host (real CLI subprocess)", async () => {
    const server = await startLocalServer((req, res) => {
      res.setHeader("x-drts-candidate-sha", FULL_SHA_A);
      if (req.url === "/") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      if (req.url?.startsWith("/api/auth/tenant/login")) {
        res.writeHead(307, {
          location: buildGoogleAuthUrl(server.origin, {
            host: "https://evil.example.com",
          }),
          "cache-control": "no-store",
          "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_TENANT}; Path=/api/auth; Secure; HttpOnly`,
        });
        res.end();
        return;
      }
      res.writeHead(400);
      res.end("{}");
    });
    openClosers.push(server.close);

    const result = await runSubprocess([
      SCRIPT_PATH,
      "--tenant-origin",
      server.origin,
      "--enterprise-origin",
      server.origin,
      "--json",
    ]);

    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout) as VerificationReport;
    expect(report.ok).toBe(false);
    expect(report.entries.tenant.login.checks.locationIsGoogleAccounts).toBe(
      false,
    );
    expect(report.entries.tenant.googleAuthorization.skipped).toBe(true);
    assertZeroCanaryLeak(result.stdout);

    // Also reject lookalike subdomain host accounts.google.com.evil.example
    const { runCli } = await loadVerifier();
    const { fetchImpl, records } = createMockFetch({
      tenantLoginOverride: () =>
        makeResponse(307, "", {
          location: buildGoogleAuthUrl(TENANT_ORIGIN, {
            host: "https://accounts.google.com.evil.example",
          }),
          "cache-control": "no-store",
          "x-drts-candidate-sha": FULL_SHA_A,
          "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_TENANT}; Path=/api/auth; Secure; HttpOnly`,
        }),
    });
    let out = "";
    const lookalikeCode = await runCli(
      [
        "--tenant-origin",
        TENANT_ORIGIN,
        "--enterprise-origin",
        ENTERPRISE_ORIGIN,
        "--json",
      ],
      { fetchImpl, stdout: (t) => (out += t) },
    );
    expect(lookalikeCode).toBe(1);
    expect(records.some((r) => r.url.includes("evil.example"))).toBe(false);
    assertZeroCanaryLeak(out);
  });

  it("exits non-zero when code_challenge_method=S256 is missing or plain (real CLI subprocess)", async () => {
    const server = await startLocalServer((req, res) => {
      res.setHeader("x-drts-candidate-sha", FULL_SHA_A);
      if (req.url === "/") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      if (req.url?.startsWith("/api/auth/tenant/login")) {
        res.writeHead(307, {
          location: buildGoogleAuthUrl(server.origin, {
            codeChallengeMethod: null,
          }),
          "cache-control": "no-store",
          "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_TENANT}; Path=/api/auth; Secure; HttpOnly`,
        });
        res.end();
        return;
      }
      res.writeHead(400);
      res.end("{}");
    });
    openClosers.push(server.close);

    const missingResult = await runSubprocess([
      SCRIPT_PATH,
      "--tenant-origin",
      server.origin,
      "--enterprise-origin",
      server.origin,
      "--json",
    ]);

    expect(missingResult.status).toBe(1);
    const missingReport = JSON.parse(
      missingResult.stdout,
    ) as VerificationReport;
    expect(
      missingReport.entries.tenant.login.checks.codeChallengeMethodS256,
    ).toBe(false);
    expect(missingReport.entries.tenant.googleAuthorization.skipped).toBe(true);
    assertZeroCanaryLeak(missingResult.stdout);

    // Also reject plain PKCE
    const { runCli } = await loadVerifier();
    const { fetchImpl } = createMockFetch({
      enterpriseLoginOverride: () =>
        makeResponse(307, "", {
          location: buildGoogleAuthUrl(ENTERPRISE_ORIGIN, {
            codeChallengeMethod: "plain",
          }),
          "cache-control": "no-store",
          "x-drts-candidate-sha": FULL_SHA_A,
          "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_ENTERPRISE}; Path=/api/auth; Secure; HttpOnly`,
        }),
    });
    let out = "";
    const plainCode = await runCli(
      [
        "--tenant-origin",
        TENANT_ORIGIN,
        "--enterprise-origin",
        ENTERPRISE_ORIGIN,
        "--json",
      ],
      { fetchImpl, stdout: (t) => (out += t) },
    );
    expect(plainCode).toBe(1);
    const plainReport = JSON.parse(out) as VerificationReport;
    expect(
      plainReport.entries.enterprise.login.checks.codeChallengeMethodS256,
    ).toBe(false);
  });

  it("rejects mismatched redirect_uri, missing cookie flags, missing no-store, missing nonce/state", async () => {
    const { verifyTenantGoogleLoginEntries } = await loadVerifier();

    const cases: Array<{
      name: string;
      override: () => Response;
      failedCheck: string;
    }> = [
      {
        name: "wrong redirect_uri",
        override: () =>
          makeResponse(307, "", {
            location: buildGoogleAuthUrl(TENANT_ORIGIN, {
              redirectUri: `${ENTERPRISE_ORIGIN}/api/auth/tenant/callback`,
            }),
            "cache-control": "no-store",
            "x-drts-candidate-sha": FULL_SHA_A,
            "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_TENANT}; Path=/api/auth; Secure; HttpOnly`,
          }),
        failedCheck: "redirectUriExactMatch",
      },
      {
        name: "missing HttpOnly",
        override: () =>
          makeResponse(307, "", {
            location: buildGoogleAuthUrl(TENANT_ORIGIN),
            "cache-control": "no-store",
            "x-drts-candidate-sha": FULL_SHA_A,
            "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_TENANT}; Path=/api/auth; Secure`,
          }),
        failedCheck: "stateCookieHttpOnly",
      },
      {
        name: "missing Secure",
        override: () =>
          makeResponse(307, "", {
            location: buildGoogleAuthUrl(TENANT_ORIGIN),
            "cache-control": "no-store",
            "x-drts-candidate-sha": FULL_SHA_A,
            "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_TENANT}; Path=/api/auth; HttpOnly`,
          }),
        failedCheck: "stateCookieSecure",
      },
      {
        name: "missing no-store",
        override: () =>
          makeResponse(307, "", {
            location: buildGoogleAuthUrl(TENANT_ORIGIN),
            "cache-control": "private, max-age=60",
            "x-drts-candidate-sha": FULL_SHA_A,
            "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_TENANT}; Path=/api/auth; Secure; HttpOnly`,
          }),
        failedCheck: "cacheControlNoStore",
      },
      {
        name: "missing nonce",
        override: () =>
          makeResponse(307, "", {
            location: buildGoogleAuthUrl(TENANT_ORIGIN, {
              nonce: null as unknown as string,
            }),
            "cache-control": "no-store",
            "x-drts-candidate-sha": FULL_SHA_A,
            "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_TENANT}; Path=/api/auth; Secure; HttpOnly`,
          }),
        failedCheck: "noncePresent",
      },
      {
        name: "missing state",
        override: () =>
          makeResponse(307, "", {
            location: buildGoogleAuthUrl(TENANT_ORIGIN, {
              state: null as unknown as string,
            }),
            "cache-control": "no-store",
            "x-drts-candidate-sha": FULL_SHA_A,
            "set-cookie": `drts_tenant_oidc_state=${CANARY_COOKIE_TENANT}; Path=/api/auth; Secure; HttpOnly`,
          }),
        failedCheck: "statePresent",
      },
    ];

    for (const c of cases) {
      const { fetchImpl } = createMockFetch({
        tenantLoginOverride: c.override,
      });
      const { report } = await verifyTenantGoogleLoginEntries({
        tenantOrigin: TENANT_ORIGIN,
        enterpriseOrigin: ENTERPRISE_ORIGIN,
        fetchImpl,
      });
      expect(report.ok, c.name).toBe(false);
      expect(report.entries.tenant.login.checks[c.failedCheck], c.name).toBe(
        false,
      );
      assertZeroCanaryLeak(JSON.stringify(report));
    }
  });

  it("rejects callback negative failures and any emitted session cookie", async () => {
    const { verifyTenantGoogleLoginEntries } = await loadVerifier();

    // Missing code returns 200
    const missingCode = createMockFetch({
      callbackOverride: (_origin, url) => {
        if (!url.searchParams.get("code")) {
          return makeResponse(200, "unexpected");
        }
        return null;
      },
    });
    const r1 = await verifyTenantGoogleLoginEntries({
      tenantOrigin: TENANT_ORIGIN,
      enterpriseOrigin: ENTERPRISE_ORIGIN,
      fetchImpl: missingCode.fetchImpl,
    });
    expect(r1.report.ok).toBe(false);
    expect(r1.report.entries.tenant.callbackNegatives.missingCode.passed).toBe(
      false,
    );

    // Missing cookie redirects correctly but leaks a session cookie
    const leakedSession = createMockFetch({
      callbackOverride: (_origin, url, cookie) => {
        if (url.searchParams.get("code") && !cookie) {
          const failurePath =
            url.origin === TENANT_ORIGIN ? "/login" : "/auth-required";
          return makeResponse(307, "", {
            location: `${url.origin}${failurePath}?error=AUTH_STATE_EXPIRED`,
            "set-cookie":
              "drts_tenant_session=SHOULD_NOT_APPEAR_12345; HttpOnly; Secure",
          });
        }
        return null;
      },
    });
    const r2 = await verifyTenantGoogleLoginEntries({
      tenantOrigin: TENANT_ORIGIN,
      enterpriseOrigin: ENTERPRISE_ORIGIN,
      fetchImpl: leakedSession.fetchImpl,
    });
    expect(r2.report.ok).toBe(false);
    expect(
      r2.report.entries.tenant.callbackNegatives.missingCookie
        .sessionCookieIssued,
    ).toBe(true);
    expect(JSON.stringify(r2.report)).not.toContain("SHOULD_NOT_APPEAR_12345");

    // Tenant state mismatch redirects to wrong path (/auth-required instead of /login)
    const wrongMismatchPath = createMockFetch({
      callbackOverride: (origin, url, cookie) => {
        if (
          origin === TENANT_ORIGIN &&
          url.searchParams.get("code") &&
          cookie
        ) {
          return makeResponse(307, "", {
            location: `${origin}/auth-required?error=AUTH_STATE_MISMATCH`,
          });
        }
        return null;
      },
    });
    const r3 = await verifyTenantGoogleLoginEntries({
      tenantOrigin: TENANT_ORIGIN,
      enterpriseOrigin: ENTERPRISE_ORIGIN,
      fetchImpl: wrongMismatchPath.fetchImpl,
    });
    expect(r3.report.ok).toBe(false);
    expect(
      r3.report.entries.tenant.callbackNegatives.stateMismatch.passed,
    ).toBe(false);
  });

  describe.each([
    { probe: "missingCode", error: "AUTH_LOGIN_FAILED" },
    { probe: "missingCookie", error: "AUTH_STATE_EXPIRED" },
    { probe: "stateMismatch", error: "AUTH_STATE_MISMATCH" },
  ] as const)("callback $probe on one entry", ({ probe, error }) => {
    const probeOf = (url: URL, cookie: string) =>
      !url.searchParams.get("code")
        ? "missingCode"
        : cookie
          ? "stateMismatch"
          : "missingCookie";
    const good = `${ENTERPRISE_ORIGIN}/auth-required?error=${error}`;

    it.each([
      {
        name: "still answers raw JSON",
        answer: () =>
          makeResponse(
            400,
            JSON.stringify({ error: "AUTH_SESSION_EXCHANGE_DENIED" }),
            { "content-type": "application/json" },
          ),
        message: "expected 302/307, got 400",
      },
      {
        name: "redirects to another domain",
        answer: () =>
          makeResponse(307, "", {
            location: `https://evil.example.com/auth-required?error=${error}`,
          }),
        message: `expected origin ${ENTERPRISE_ORIGIN}, got https://evil.example.com`,
      },
      {
        name: "issues a session cookie",
        answer: () =>
          makeResponse(307, "", {
            location: good,
            "set-cookie": "drts_tenant_session=SHOULD_NOT_APPEAR_12345; Path=/",
          }),
        message: "unexpectedly issued a session cookie",
      },
      {
        name: "uses the other entry's failure page",
        answer: () =>
          makeResponse(307, "", {
            location: `${ENTERPRISE_ORIGIN}/login?error=${error}`,
          }),
        message: "expected path /auth-required, got /login",
      },
      {
        name: "reports another code",
        answer: () =>
          makeResponse(307, "", {
            location: `${ENTERPRISE_ORIGIN}/auth-required?error=OTHER`,
          }),
        message: `expected error=${error}, got OTHER`,
      },
      {
        name: "adds an upstream message to the address",
        answer: () =>
          makeResponse(307, "", { location: `${good}&message=UPSTREAM_TEXT` }),
        message: "redirect carries more than the error code",
      },
    ])("exits non-zero when it $name", async ({ answer, message }) => {
      const { runCli } = await loadVerifier();
      const { fetchImpl, records } = createMockFetch({
        callbackOverride: (origin, url, cookie) =>
          origin === ENTERPRISE_ORIGIN && probeOf(url, cookie) === probe
            ? answer()
            : null,
      });
      let out = "";
      const code = await runCli(
        [
          "--tenant-origin",
          TENANT_ORIGIN,
          "--enterprise-origin",
          ENTERPRISE_ORIGIN,
          "--json",
        ],
        { fetchImpl, stdout: (t) => (out += t) },
      );
      expect(code).toBe(1);
      const report = JSON.parse(out) as VerificationReport;
      const name = probe.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      expect(report.errors).toContain(
        `enterprise: callback ${name} ${message}`,
      );
      // Only this probe fails, so the exit code is due to this answer.
      expect(report.entries.tenant.passed).toBe(true);
      expect(
        Object.entries(report.entries.enterprise.callbackNegatives)
          .filter(
            ([, value]) =>
              typeof value === "object" &&
              !Array.isArray(value) &&
              !(value as CallbackProbe).passed,
          )
          .map(([key]) => key),
      ).toEqual([probe]);
      expect(out).not.toContain("SHOULD_NOT_APPEAR_12345");
      expect(out).not.toContain("UPSTREAM_TEXT");
      expect(records.some((r) => r.url.includes("evil.example"))).toBe(false);
      assertZeroCanaryLeak(out);
    });
  });

  it("classifies Google responses as rejected, indeterminate, or accepted and stops outside accounts.google.com", async () => {
    const { runCli } = await loadVerifier();

    // redirect_uri_mismatch
    const mismatchMock = createMockFetch({
      googleOverride: () =>
        makeResponse(
          400,
          "<html><title>Error 400: redirect_uri_mismatch</title><body>redirect_uri_mismatch</body></html>",
        ),
    });
    let outMismatch = "";
    const mismatchCode = await runCli(
      [
        "--tenant-origin",
        TENANT_ORIGIN,
        "--enterprise-origin",
        ENTERPRISE_ORIGIN,
        "--json",
      ],
      { fetchImpl: mismatchMock.fetchImpl, stdout: (t) => (outMismatch += t) },
    );
    expect(mismatchCode).toBe(1);
    const mismatchReport = JSON.parse(outMismatch) as VerificationReport;
    expect(mismatchReport.entries.tenant.googleAuthorization.verdict).toBe(
      "rejected",
    );
    expect(mismatchReport.entries.tenant.googleAuthorization.reason).toBe(
      "redirect_uri_mismatch",
    );
    expect(
      mismatchReport.entries.tenant.googleAuthorization.rejectedRedirectUri,
    ).toBe(`${TENANT_ORIGIN}/api/auth/tenant/callback`);

    // invalid_client
    const invalidClientMock = createMockFetch({
      googleOverride: () =>
        makeResponse(
          401,
          "<html><body>Error 401: invalid_client</body></html>",
        ),
    });
    let outInvalid = "";
    const invalidCode = await runCli(
      [
        "--tenant-origin",
        TENANT_ORIGIN,
        "--enterprise-origin",
        ENTERPRISE_ORIGIN,
        "--json",
      ],
      {
        fetchImpl: invalidClientMock.fetchImpl,
        stdout: (t) => (outInvalid += t),
      },
    );
    expect(invalidCode).toBe(1);
    const invalidReport = JSON.parse(outInvalid) as VerificationReport;
    expect(invalidReport.entries.tenant.googleAuthorization.verdict).toBe(
      "rejected",
    );
    expect(invalidReport.entries.tenant.googleAuthorization.reason).toBe(
      "invalid_client",
    );

    // Unrecognized 200 HTML -> indeterminate (never accepted)
    const unknownMock = createMockFetch({
      googleOverride: () =>
        makeResponse(
          200,
          "<html><title>Notice</title><body>Plain interstitial</body></html>",
        ),
    });
    let outUnknown = "";
    const unknownCode = await runCli(
      [
        "--tenant-origin",
        TENANT_ORIGIN,
        "--enterprise-origin",
        ENTERPRISE_ORIGIN,
        "--json",
      ],
      { fetchImpl: unknownMock.fetchImpl, stdout: (t) => (outUnknown += t) },
    );
    expect(unknownCode).toBe(1);
    const unknownReport = JSON.parse(outUnknown) as VerificationReport;
    expect(unknownReport.entries.tenant.googleAuthorization.verdict).toBe(
      "indeterminate",
    );
    expect(unknownReport.entries.tenant.googleAuthorization.passed).toBe(false);

    // Redirect leaves accounts.google.com -> stop without fetching external host
    const leaveMock = createMockFetch({
      googleOverride: () =>
        makeResponse(302, "", { location: "https://other.example.com/step" }),
    });
    let outLeave = "";
    const leaveCode = await runCli(
      [
        "--tenant-origin",
        TENANT_ORIGIN,
        "--enterprise-origin",
        ENTERPRISE_ORIGIN,
        "--json",
      ],
      { fetchImpl: leaveMock.fetchImpl, stdout: (t) => (outLeave += t) },
    );
    expect(leaveCode).toBe(1);
    expect(
      leaveMock.records.some((r) => r.url.includes("other.example.com")),
    ).toBe(false);
    const leaveReport = JSON.parse(outLeave) as VerificationReport;
    expect(leaveReport.entries.tenant.googleAuthorization.verdict).toBe(
      "indeterminate",
    );
    expect(leaveReport.entries.tenant.googleAuthorization.reason).toBe(
      "redirect_left_accounts_google_com",
    );

    // Real /v3/signin/identifier HTML referencing window.grecaptcha JS is still accepted
    const { classifyGoogleAuthResponse } = await loadVerifier();
    const grecaptchaJsPage = classifyGoogleAuthResponse({
      finalUrl: "https://accounts.google.com/v3/signin/identifier?o2v=2",
      finalStatus: 200,
      bodyText:
        "<html><head><title>Sign in - Google Accounts</title></head><body><script>window.grecaptcha.enterprise</script>accounts.google.com/v3/signin</body></html>",
      expectedRedirectUri: `${TENANT_ORIGIN}/api/auth/tenant/callback`,
    });
    expect(grecaptchaJsPage.verdict).toBe("accepted");
    expect(grecaptchaJsPage.passed).toBe(true);

    // Actual /sorry/index or unusual traffic page is indeterminate
    const sorryPage = classifyGoogleAuthResponse({
      finalUrl: "https://accounts.google.com/sorry/index",
      finalStatus: 200,
      bodyText:
        "<html><title>About this page</title><body>Our systems have detected unusual traffic</body></html>",
      expectedRedirectUri: `${TENANT_ORIGIN}/api/auth/tenant/callback`,
    });
    expect(sorryPage.verdict).toBe("indeterminate");
    expect(sorryPage.reason).toBe("challenge_or_interstitial");
    expect(sorryPage.passed).toBe(false);
  });

  it("invalidates the run on before/after x-drts-candidate-sha drift or missing/non-full SHA", async () => {
    const { runCli } = await loadVerifier();

    const driftMock = createMockFetch({
      tenantShaBefore: FULL_SHA_A,
      tenantShaAfter: FULL_SHA_B,
    });
    let outDrift = "";
    const driftCode = await runCli(
      [
        "--tenant-origin",
        TENANT_ORIGIN,
        "--enterprise-origin",
        ENTERPRISE_ORIGIN,
        "--json",
      ],
      { fetchImpl: driftMock.fetchImpl, stdout: (t) => (outDrift += t) },
    );
    expect(driftCode).toBe(1);
    const driftReport = JSON.parse(outDrift) as VerificationReport;
    expect(driftReport.ok).toBe(false);
    expect(driftReport.deploymentSha.consistent).toBe(false);
    expect(driftReport.deploymentSha.invalidatedDueToShaDrift).toBe(true);
    expect(driftReport.deploymentSha.verifiedSha).toBeNull();
    assertZeroCanaryLeak(outDrift);

    const shortShaMock = createMockFetch({
      enterpriseShaBefore: "unconfigured",
      enterpriseShaAfter: "unconfigured",
    });
    let outShort = "";
    const shortCode = await runCli(
      [
        "--tenant-origin",
        TENANT_ORIGIN,
        "--enterprise-origin",
        ENTERPRISE_ORIGIN,
        "--json",
      ],
      { fetchImpl: shortShaMock.fetchImpl, stdout: (t) => (outShort += t) },
    );
    expect(shortCode).toBe(1);
    const shortReport = JSON.parse(outShort) as VerificationReport;
    expect(shortReport.deploymentSha.consistent).toBe(false);
  });

  it("loads tenant and enterprise origins from --runtime-before JSON file", async () => {
    const { runCli } = await loadVerifier();
    const { fetchImpl } = createMockFetch();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entry-oidc-rb-"));
    tempDirs.push(dir);
    const runtimeBeforePath = path.join(dir, "runtime-before.json");
    fs.writeFileSync(
      runtimeBeforePath,
      JSON.stringify({
        tenant: {
          service: "drts-dev-tenant-console-web",
          origin: TENANT_ORIGIN,
          sha: FULL_SHA_A,
        },
        enterprise: {
          service: "drts-dev-enterprise-dispatch-web",
          origin: ENTERPRISE_ORIGIN,
          sha: FULL_SHA_A,
        },
      }),
      "utf8",
    );

    let out = "";
    const code = await runCli(
      ["--runtime-before", runtimeBeforePath, "--json"],
      {
        fetchImpl,
        stdout: (t) => (out += t),
      },
    );
    expect(code).toBe(0);
    const report = JSON.parse(out) as VerificationReport;
    expect(report.entries.tenant.origin).toBe(TENANT_ORIGIN);
    expect(report.entries.enterprise.origin).toBe(ENTERPRISE_ORIGIN);
    assertZeroCanaryLeak(out);
  });
});
