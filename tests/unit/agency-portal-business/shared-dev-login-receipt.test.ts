import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

// Mock only @playwright/test so the real main(), openRole(),
// recordNormalRoleLogin(), probe(), record(), and save() in
// shared-dev-trip-record.mjs and shared-dev-locale.mjs execute offline with
// zero browser processes or network sockets.
const { launchMock, playwrightExpectMock } = vi.hoisted(() => ({
  launchMock: vi.fn(async () => ({
    close: async () => {},
  })),
  playwrightExpectMock: vi.fn((target: Record<string, unknown>) => ({
    toHaveAttribute: async (_attr: string, expected: string) => {
      const actual = (target.__attr as (() => string) | undefined)?.();
      if (actual !== expected) {
        throw new Error(`expected attr "${actual}" to equal "${expected}"`);
      }
    },
    toBeVisible: async () => {
      if (target.__matches !== undefined) {
        if (!target.__matches) {
          throw new Error("heading-not-visible-or-mismatched");
        }
        return;
      }
      const count = (target.__count as (() => number) | undefined)?.();
      if (!count) {
        throw new Error("element-not-visible");
      }
    },
    toHaveText: async (expected: string) => {
      const actual = (target.__text as (() => string | null) | undefined)?.();
      if (actual !== expected) {
        throw new Error(`expected text "${actual}" to equal "${expected}"`);
      }
    },
    toHaveCount: async (expected: number) => {
      const actual = (target.__count as (() => number) | undefined)?.();
      if (actual !== expected) {
        throw new Error(`expected count ${actual} to equal ${expected}`);
      }
    },
  })),
}));

vi.mock("@playwright/test", () => ({
  chromium: {
    launch: launchMock,
  },
  expect: playwrightExpectMock,
}));

const AGENCY_ID = "agency_1f1710fc6d5041e785f9ed529d2fcdd0";
const ORIGIN = "https://fixture.invalid";
const SYNTH_EMAIL = "synth-agency@example.invalid";
const SYNTH_VIEWER_PASSWORD = "synth-viewer-secret-value";
const SYNTH_EXPORTER_PASSWORD = "synth-exporter-secret-value";
const SYNTH_BEARER = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb";
const SYNTH_JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aC11c2VyIn0.c2lnbmF0dXJlMTIzNDU";
const SYNTH_COOKIE = "drts_session=secret-cookie-value; HttpOnly; Secure";
const SYNTH_RAW_BODY = JSON.stringify({
  error: {
    code: "INVALID_CREDENTIALS",
    message: `raw body with ${SYNTH_EMAIL} ${SYNTH_VIEWER_PASSWORD}`,
  },
});

const tripProbePath =
  "../../e2e/agency-portal-business/shared-dev-trip-record.mjs";
const localeProbePath =
  "../../e2e/agency-portal-business/shared-dev-locale.mjs";
const auditHelperPath =
  "../../e2e/agency-portal-business/shared-dev-access-audit.mjs";
const matrixHelperPath =
  "../../e2e/agency-portal-business/shared-dev-locale-matrix.mjs";

type LoginFailureReceipt = {
  role: string;
  step: string;
  httpStatus: number | null;
  hasHttpResponse: boolean;
  failureClass: string;
  reason: string;
};

type LoginClassification = {
  ok: boolean;
  httpStatus: number | null;
  hasHttpResponse: boolean;
  failureClass: string | null;
  reason: string | null;
};

const tripModule = (await import(tripProbePath)) as {
  LOGIN_FAILURE_CLASSES: Record<string, string>;
  LOGIN_CHECK_CODES?: Record<string, string>;
  normalizeHttpStatus: (status: unknown) => number | null;
  classifyNormalPasswordLoginStatus: (status: unknown) => LoginClassification;
  classifyNormalPasswordLoginResponse: (
    response: unknown,
  ) => LoginClassification;
  buildDeidentifiedLoginFailureReceipt: (
    input?: Record<string, unknown>,
  ) => LoginFailureReceipt;
  extractSafeLoginFailureReceipt: (
    error: unknown,
  ) => LoginFailureReceipt | null;
  openRole: (
    browser: unknown,
    role: string,
    cfg: Record<string, unknown>,
  ) => Promise<{
    context: { close: () => Promise<void> };
    page: unknown;
    roleBinding: Record<string, unknown>;
    httpStatus: number;
  }>;
  recordNormalRoleLogin: (input: {
    browser: unknown;
    role: string;
    cfg: Record<string, unknown>;
    record: (
      label: string,
      action: () => Promise<Record<string, unknown>>,
    ) => Promise<Record<string, unknown> | null>;
    label: string;
    roleBindings: Record<string, unknown>;
  }) => Promise<{
    context: { close: () => Promise<void> };
    page: unknown;
    roleBinding: Record<string, unknown>;
    httpStatus: number;
  } | null>;
  main: () => Promise<void>;
};

const localeModule = (await import(localeProbePath)) as {
  main: () => Promise<void>;
};

const auditModule = (await import(auditHelperPath)) as {
  findSensitiveReceiptLeaks: (
    value: unknown,
  ) => Array<{ path: string; kind: string }>;
};

const matrixModule = (await import(matrixHelperPath)) as {
  MATRIX_COPY: Record<"en" | "zh", { loginTitle: string; inviteTitle: string }>;
};

type VisitLoginBehavior =
  | { kind: "http"; status: number; contextCloseRejectMessage?: string }
  | { kind: "goto-throws"; errorMessage: string }
  | { kind: "sha-mismatch" }
  | { kind: "unexpected-redirect"; pathname: string };

type SessionBehavior =
  | { kind: "http"; status: number }
  | { kind: "envelope-null" }
  | { kind: "envelope-empty" }
  | { kind: "json-throws"; errorMessage: string }
  | { kind: "agency-mismatch" }
  | { kind: "roles-empty" }
  | { kind: "sensitive-principal-id" }
  | { kind: "unprojected-sensitive-email" };

type LoginBehavior =
  | {
      kind: "http";
      status: number;
      clickRejectAfterResponse?: boolean;
      contextCloseRejectMessage?: string;
      visitLogin?: VisitLoginBehavior;
      session?: SessionBehavior;
    }
  | {
      kind: "no-response";
      errorMessage: string;
      visitLogin?: VisitLoginBehavior;
    }
  | {
      kind: "password-fill-throws-value";
      visitLogin?: VisitLoginBehavior;
    };

type ObservedCalls = {
  loginSubmitCount: Record<"viewer" | "exporter", number>;
  contextClosed: Record<"viewer" | "exporter", boolean>;
  protectedOps: string[];
  forbiddenResponseReads: string[];
  waitForUrlCalls: string[];
};

type ProbeReport = {
  status: string;
  checks: Array<Record<string, unknown>>;
  pendingChecks?: string[];
};

function createTrackedResponse(
  status: number,
  url: string,
  method: string,
  observed: ObservedCalls,
) {
  return {
    url: () => url,
    request: () => ({ method: () => method }),
    status: () => status,
    statusText: () => {
      observed.forbiddenResponseReads.push("statusText");
      return `statusText ${SYNTH_EMAIL} ${SYNTH_VIEWER_PASSWORD}`;
    },
    headers: () => {
      observed.forbiddenResponseReads.push("headers");
      return {
        "set-cookie": SYNTH_COOKIE,
        authorization: SYNTH_BEARER,
      };
    },
    allHeaders: async () => {
      observed.forbiddenResponseReads.push("allHeaders");
      return {
        "set-cookie": SYNTH_COOKIE,
        authorization: SYNTH_BEARER,
      };
    },
    text: async () => {
      observed.forbiddenResponseReads.push("text");
      return SYNTH_RAW_BODY;
    },
    json: async () => {
      observed.forbiddenResponseReads.push("json");
      return JSON.parse(SYNTH_RAW_BODY) as unknown;
    },
    body: async () => {
      observed.forbiddenResponseReads.push("body");
      return Buffer.from(SYNTH_RAW_BODY);
    },
  };
}

function createOfflineBrowser(
  headSha: string,
  loginBehavior: LoginBehavior,
  observed: ObservedCalls,
) {
  const createPublicPage = () => {
    let currentUrl = new URL(ORIGIN);
    let activeLocale: "zh" | "en" = "zh";
    const toHtmlLang = (loc: "zh" | "en") => (loc === "zh" ? "zh-Hant" : "en");
    return {
      url: () => currentUrl.toString(),
      goto: async (target: string) => {
        const requested = new URL(target);
        if (
          requested.pathname !== "/login" &&
          requested.pathname !== "/invite"
        ) {
          observed.protectedOps.push(`public-goto:${requested.pathname}`);
          currentUrl = new URL(
            `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
            ORIGIN,
          );
        } else {
          currentUrl = requested;
        }
        return {
          status: () => 200,
          headers: () => ({ "x-drts-candidate-sha": headSha }),
        };
      },
      reload: async () => ({
        status: () => 200,
        headers: () => ({ "x-drts-candidate-sha": headSha }),
      }),
      request: {
        get: async (target: string) => {
          const requested = new URL(target);
          if (
            requested.pathname !== "/login" &&
            requested.pathname !== "/invite"
          ) {
            return {
              status: () => 307,
              headers: () => ({
                location: `/login?redirect_uri=${encodeURIComponent(requested.pathname)}`,
              }),
            };
          }
          return { status: () => 200, headers: () => ({}) };
        },
      },
      setViewportSize: async () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async () => true,
      context: () => ({
        addCookies: async (cookies: Array<{ name: string; value: string }>) => {
          if (cookies.some((c) => c.name === "drts-locale-v2")) {
            activeLocale = "zh";
          }
        },
      }),
      locator: (selector: string) => {
        if (selector === "html") {
          return {
            __attr: () => toHtmlLang(activeLocale),
            getAttribute: async (attr: string) =>
              attr === "lang" ? toHtmlLang(activeLocale) : null,
          };
        }
        if (selector === "main") {
          return {
            getByRole: (role: string) => {
              if (role !== "alert") return { __count: () => 0 };
              if (currentUrl.pathname === "/invite") {
                return {
                  __text: () =>
                    activeLocale === "zh"
                      ? "邀請連結無效。請向平台管理者確認。"
                      : "Invalid invitation link. Please contact the platform administrator.",
                };
              }
              return { __text: () => null };
            },
          };
        }
        return {};
      },
      getByRole: (
        role: string,
        opts?: { name?: string | RegExp; exact?: boolean },
      ) => {
        const name = opts?.name;
        if (role === "button") {
          if (
            name === "切換語言至 English" ||
            name === "Switch language to Traditional Chinese"
          ) {
            return {
              click: async () => {
                activeLocale = name === "切換語言至 English" ? "en" : "zh";
              },
            };
          }
          return {
            focus: async () => {},
            evaluate: async () => ({
              focused: true,
              visible: true,
              inViewport: true,
            }),
          };
        }
        if (role === "heading") {
          const expectedHeading =
            currentUrl.pathname === "/login"
              ? matrixModule.MATRIX_COPY[activeLocale].loginTitle
              : matrixModule.MATRIX_COPY[activeLocale].inviteTitle;
          return { __matches: name === expectedHeading };
        }
        if (role === "link") {
          if (currentUrl.pathname === "/login") {
            const redirectUri =
              currentUrl.searchParams.get("redirect_uri") ?? "/";
            return {
              getAttribute: async () =>
                `/api/auth/agency/login?redirect_uri=${encodeURIComponent(redirectUri)}`,
            };
          }
          if (currentUrl.pathname === "/invite") {
            const token = currentUrl.searchParams.get("token");
            return {
              getAttribute: async () =>
                token ? `/api/auth/agency/login?token=${token}` : null,
            };
          }
          return { getAttribute: async () => null };
        }
        return {};
      },
    };
  };

  let roleContextCount = 0;
  const createRoleContext = () => {
    let roleKey: "viewer" | "exporter" =
      roleContextCount++ === 0 ? "viewer" : "exporter";
    let currentUrl = new URL(ORIGIN);
    const pendingResolvers: Array<{
      predicate: (res: {
        url: () => string;
        request: () => { method: () => string };
      }) => boolean;
      resolve: (res: ReturnType<typeof createTrackedResponse>) => void;
    }> = [];

    const context = {
      setDefaultTimeout: () => {},
      setDefaultNavigationTimeout: () => {},
      request: {
        get: async (target: string) => {
          const u = new URL(target);
          observed.protectedOps.push(`context.request.get:${u.pathname}`);
          if (u.pathname === "/api/auth/session") {
            const sessionBehavior =
              loginBehavior.kind === "http" ? loginBehavior.session : undefined;
            if (sessionBehavior?.kind === "http") {
              return {
                status: () => sessionBehavior.status,
                json: async () => ({}),
              };
            }
            if (sessionBehavior?.kind === "envelope-null") {
              return {
                status: () => 200,
                json: async () => null,
              };
            }
            if (sessionBehavior?.kind === "envelope-empty") {
              return {
                status: () => 200,
                json: async () => ({}),
              };
            }
            if (sessionBehavior?.kind === "json-throws") {
              return {
                status: () => 200,
                json: async () => {
                  throw new Error(sessionBehavior.errorMessage);
                },
              };
            }
            const agencyId =
              sessionBehavior?.kind === "agency-mismatch"
                ? "agency_mismatch_other"
                : AGENCY_ID;
            const roles =
              sessionBehavior?.kind === "roles-empty"
                ? []
                : [`agency_${roleKey}`];
            const principalId =
              sessionBehavior?.kind === "sensitive-principal-id"
                ? SYNTH_EMAIL
                : `principal-${roleKey}`;
            return {
              status: () => 200,
              json: async () => ({
                data: {
                  active: true,
                  identity: {
                    realm: "agency",
                    actor_type: "agency_user",
                    agency_id: agencyId,
                    principal_id: principalId,
                    membership_id: `membership-${roleKey}`,
                    session_id: `session-${roleKey}`,
                    roles,
                    ...(sessionBehavior?.kind === "unprojected-sensitive-email"
                      ? { email: SYNTH_EMAIL }
                      : {}),
                  },
                },
              }),
            };
          }
          return { status: () => 404, json: async () => ({}) };
        },
      },
      newPage: async () => ({
        url: () => currentUrl.toString(),
        goto: async (target: string) => {
          const u = new URL(target);
          if (u.pathname !== "/login") {
            observed.protectedOps.push(`role-goto:${u.pathname}`);
          } else if (loginBehavior.visitLogin) {
            const vl = loginBehavior.visitLogin;
            if (vl.kind === "goto-throws") {
              throw new Error(vl.errorMessage);
            }
            if (vl.kind === "http") {
              currentUrl = u;
              return {
                status: () => vl.status,
                headers: () => ({ "x-drts-candidate-sha": headSha }),
              };
            }
            if (vl.kind === "sha-mismatch") {
              currentUrl = u;
              return {
                status: () => 200,
                headers: () => ({ "x-drts-candidate-sha": "b".repeat(40) }),
              };
            }
            if (vl.kind === "unexpected-redirect") {
              currentUrl = new URL(vl.pathname, ORIGIN);
              return {
                status: () => 200,
                headers: () => ({ "x-drts-candidate-sha": headSha }),
              };
            }
          }
          currentUrl = u;
          return {
            status: () => 200,
            headers: () => ({ "x-drts-candidate-sha": headSha }),
          };
        },
        waitForURL: async (cond: string | ((u: URL) => boolean)) => {
          const desc = typeof cond === "string" ? cond : "predicate";
          observed.waitForUrlCalls.push(desc);
          observed.protectedOps.push(`waitForURL:${desc}`);
          if (typeof cond === "string") {
            currentUrl = new URL(cond);
          }
        },
        waitForResponse: (
          predicate: (res: {
            url: () => string;
            request: () => { method: () => string };
          }) => boolean,
        ) => {
          if (loginBehavior.kind === "no-response") {
            return Promise.reject(new Error(loginBehavior.errorMessage));
          }
          return new Promise((resolveFn) => {
            pendingResolvers.push({ predicate, resolve: resolveFn });
          });
        },
        request: {
          get: async (target: string) => {
            const u = new URL(target);
            observed.protectedOps.push(`page.request.get:${u.pathname}`);
            return { status: () => 404, json: async () => ({}) };
          },
        },
        locator: (selector: string) => {
          if (selector === "html") {
            return { getAttribute: async () => "en" };
          }
          if (selector === 'input[type="email"]') {
            return {
              fill: async (email: string) => {
                roleKey = email.includes("+exporter@") ? "exporter" : "viewer";
              },
            };
          }
          if (selector === 'input[type="password"]') {
            return {
              fill: async (value: string) => {
                if (loginBehavior.kind === "password-fill-throws-value") {
                  throw new Error(value);
                }
              },
            };
          }
          if (selector === 'button[type="submit"]') {
            return {
              click: async () => {
                observed.loginSubmitCount[roleKey] += 1;
                if (loginBehavior.kind === "http") {
                  const res = createTrackedResponse(
                    loginBehavior.status,
                    `${ORIGIN}/api/auth/agency/password-login`,
                    "POST",
                    observed,
                  );
                  for (const entry of [...pendingResolvers]) {
                    if (entry.predicate(res)) {
                      entry.resolve(res);
                    }
                  }
                  if (loginBehavior.clickRejectAfterResponse) {
                    await new Promise<void>((resolveTick) =>
                      setImmediate(resolveTick),
                    );
                    throw new Error("submit-click-rejected-after-response");
                  }
                }
              },
            };
          }
          return { fill: async () => {}, click: async () => {} };
        },
      }),
      close: async () => {
        observed.contextClosed[roleKey] = true;
        if (
          loginBehavior.visitLogin?.kind === "http" &&
          loginBehavior.visitLogin.contextCloseRejectMessage
        ) {
          throw new Error(loginBehavior.visitLogin.contextCloseRejectMessage);
        }
        if (
          loginBehavior.kind === "http" &&
          loginBehavior.contextCloseRejectMessage
        ) {
          throw new Error(loginBehavior.contextCloseRejectMessage);
        }
      },
    };
    return context;
  };

  return {
    createPublicPage,
    createRoleContext,
  };
}

async function replayEntrypoint(
  entrypoint: "trip-record" | "locale",
  loginBehavior: LoginBehavior,
): Promise<{
  caughtError: Error | null;
  raw: string;
  report: ProbeReport;
  observed: ObservedCalls;
}> {
  const originalCwd = process.cwd();
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const gitDir = resolve(
    originalCwd,
    execFileSync("git", ["rev-parse", "--git-dir"], {
      encoding: "utf8",
    }).trim(),
  );
  const tmpDir = mkdtempSync(join(tmpdir(), "agency-login-receipt-"));
  const savedEnv: Record<string, string | undefined> = {};
  const fixture = {
    agencyId: AGENCY_ID,
    recordId: "mtr_fixture_login",
    orderId: "order_fixture_login",
    tripId: "trip_fixture_login",
    serviceDate: "2026-11-20",
  };
  const nextEnv: Record<string, string | undefined> = {
    GITHUB_ACTIONS: "true",
    GITHUB_SHA: headSha,
    EXPECTED_DEFINITION_SHA: headSha,
    EXPECTED_RUNTIME_SHA: headSha,
    DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
    DEV_GCP_REGION: "us-central1",
    AGENCY_SHARED_FIXTURE: JSON.stringify(fixture),
    GITHUB_RUN_ID: "9990009",
    GITHUB_RUN_ATTEMPT: "1",
    GIT_DIR: gitDir,
    OPS_DEV_TEST_INVITEE_EMAIL: SYNTH_EMAIL,
    OPS_DEV_AGENCY_VIEWER_PASSWORD: SYNTH_VIEWER_PASSWORD,
    OPS_DEV_AGENCY_EXPORTER_PASSWORD: SYNTH_EXPORTER_PASSWORD,
    AGENCY_ID_TOKEN: undefined,
    AGENCY_ACCESS_AUDIT_EVIDENCE_PATH: undefined,
  };
  mkdirSync(join(tmpDir, ".artifacts", "agency-shared"), { recursive: true });
  writeFileSync(
    join(tmpDir, ".artifacts", "agency-shared", "runtime-before.json"),
    JSON.stringify({
      definitionSha: headSha,
      runtimeSha: headSha,
      services: { agency: { origin: ORIGIN } },
    }),
  );
  for (const [k, v] of Object.entries(nextEnv)) {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  const observed: ObservedCalls = {
    loginSubmitCount: { viewer: 0, exporter: 0 },
    contextClosed: { viewer: false, exporter: false },
    protectedOps: [],
    forbiddenResponseReads: [],
    waitForUrlCalls: [],
  };

  const { createPublicPage, createRoleContext } = createOfflineBrowser(
    headSha,
    loginBehavior,
    observed,
  );
  let contextCallIndex = 0;
  launchMock.mockImplementationOnce(async () => ({
    newContext: async () => {
      const idx = contextCallIndex++;
      if (entrypoint === "locale" && idx < 2) {
        return {
          setDefaultTimeout: () => {},
          setDefaultNavigationTimeout: () => {},
          newPage: async () => createPublicPage(),
          close: async () => {},
        };
      }
      return createRoleContext();
    },
    close: async () => {},
  }));

  let caughtError: Error | null = null;
  try {
    process.chdir(tmpDir);
    try {
      if (entrypoint === "trip-record") {
        await tripModule.main();
      } else {
        await localeModule.main();
      }
    } catch (error) {
      caughtError = error as Error;
    }
    const raw = readFileSync(
      join(tmpDir, ".artifacts", "agency-shared", `${entrypoint}.json`),
      "utf8",
    );
    const report = JSON.parse(raw) as ProbeReport;
    return { caughtError, raw, report, observed };
  } finally {
    process.chdir(originalCwd);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const CHECK_ENTRY_META = {
  failureOrigin: "independent",
  startedOffsetMs: expect.any(Number),
  durationMs: expect.any(Number),
};

function assertCheckTimingsValid(report: ProbeReport) {
  let prevOffset = 0;
  for (const entry of report.checks) {
    const startedOffsetMs = entry.startedOffsetMs;
    const durationMs = entry.durationMs;
    expect(Number.isInteger(startedOffsetMs)).toBe(true);
    expect(Number.isInteger(durationMs)).toBe(true);
    expect(startedOffsetMs as number).toBeGreaterThanOrEqual(prevOffset);
    expect(durationMs as number).toBeGreaterThanOrEqual(0);
    prevOffset = startedOffsetMs as number;
  }
}

function assertNoSensitiveStrings(
  raw: string,
  report: ProbeReport,
  entrypoint: "trip-record" | "locale",
) {
  const loginEntries = report.checks.filter((c) => {
    const label = String(c.check ?? "");
    return (
      label.endsWith(":normal-ui-login") ||
      label.endsWith(":locale-normal-ui-login")
    );
  });
  for (const entry of loginEntries) {
    expect(auditModule.findSensitiveReceiptLeaks(entry)).toEqual([]);
  }
  const leaks = auditModule.findSensitiveReceiptLeaks(report);
  if (entrypoint === "trip-record") {
    expect(leaks).toEqual([]);
  } else {
    // locale.json intentionally retains the pre-existing anonymous matrix
    // allowlisted fields validated by hasDisallowedReceiptLeaks() in
    // shared-dev-trip-record.mjs (noSessionCookie: true, cookieValue: "fr",
    // synthetic placeholder token). No other leak is permitted anywhere.
    const unexpected = leaks.filter((leak) => {
      if (leak.kind !== "forbidden-key") return true;
      const match =
        /^checks\[(\d+)\]\.(cookieValue|noSessionCookie|token)$/.exec(
          leak.path,
        );
      if (!match) return true;
      const entry = report.checks[Number(match[1])];
      const field = match[2];
      const label = String(entry?.check ?? "");
      if (field === "noSessionCookie") {
        return !(
          /^matrix:redirect-uri-bounce:[A-Za-z0-9_-]+$/.test(label) &&
          entry?.noSessionCookie === true
        );
      }
      if (field === "cookieValue") {
        return !(
          label === "matrix:illegal-locale-cookie-fallback" &&
          entry?.cookieValue === "fr"
        );
      }
      return !(
        label === "matrix:invite-token-preserved-across-locale" &&
        entry?.token === "matrix-harness-placeholder-token" &&
        entry?.syntheticPlaceholderToken === true
      );
    });
    expect(unexpected).toEqual([]);
  }
  for (const forbidden of [
    SYNTH_EMAIL,
    SYNTH_VIEWER_PASSWORD,
    SYNTH_EXPORTER_PASSWORD,
    SYNTH_BEARER,
    SYNTH_JWT,
    SYNTH_COOKIE,
    "INVALID_CREDENTIALS",
    "raw body",
  ]) {
    expect(raw).not.toContain(forbidden);
  }
}

describe("DEV-FIX-3CF69D60797543C3 shared agency login failure receipts", () => {
  it("classifies 200, 401, 403, 429, 5xx, other valid HTTP statuses, and invalid/missing responses strictly", () => {
    expect(tripModule.normalizeHttpStatus(200)).toBe(200);
    expect(tripModule.normalizeHttpStatus(401)).toBe(401);
    expect(tripModule.normalizeHttpStatus(599)).toBe(599);
    for (const invalid of [
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      0,
      99,
      600,
      401.5,
      "401",
    ]) {
      expect(tripModule.normalizeHttpStatus(invalid)).toBeNull();
    }

    expect(tripModule.classifyNormalPasswordLoginStatus(200)).toEqual({
      ok: true,
      httpStatus: 200,
      hasHttpResponse: true,
      failureClass: null,
      reason: null,
    });
    expect(tripModule.classifyNormalPasswordLoginStatus(401)).toEqual({
      ok: false,
      httpStatus: 401,
      hasHttpResponse: true,
      failureClass: "http-401",
      reason: "normal-password-login-http-401",
    });
    expect(tripModule.classifyNormalPasswordLoginStatus(403)).toEqual({
      ok: false,
      httpStatus: 403,
      hasHttpResponse: true,
      failureClass: "http-403",
      reason: "normal-password-login-http-403",
    });
    expect(tripModule.classifyNormalPasswordLoginStatus(429)).toEqual({
      ok: false,
      httpStatus: 429,
      hasHttpResponse: true,
      failureClass: "http-429",
      reason: "normal-password-login-http-429",
    });
    for (const status of [500, 502, 503]) {
      expect(tripModule.classifyNormalPasswordLoginStatus(status)).toEqual({
        ok: false,
        httpStatus: status,
        hasHttpResponse: true,
        failureClass: "http-5xx",
        reason: `normal-password-login-http-${status}`,
      });
    }
    expect(tripModule.classifyNormalPasswordLoginStatus(400).failureClass).toBe(
      "http-4xx",
    );
    expect(tripModule.classifyNormalPasswordLoginStatus(302).failureClass).toBe(
      "http-3xx",
    );
    expect(tripModule.classifyNormalPasswordLoginStatus(204).failureClass).toBe(
      "http-non-200",
    );

    const noResponseExpected = {
      ok: false,
      httpStatus: null,
      hasHttpResponse: false,
      failureClass: "no-http-response",
      reason: "normal-password-login-no-http-response",
    };
    expect(tripModule.classifyNormalPasswordLoginResponse(null)).toEqual(
      noResponseExpected,
    );
    expect(
      tripModule.classifyNormalPasswordLoginResponse({
        status: () => {
          throw new Error("closed");
        },
      }),
    ).toEqual(noResponseExpected);
    expect(
      tripModule.classifyNormalPasswordLoginResponse({
        status: () => "401",
      }),
    ).toEqual(noResponseExpected);
  });

  it.each([
    { status: 401, failureClass: "http-401" },
    { status: 403, failureClass: "http-403" },
    { status: 429, failureClass: "http-429" },
    { status: 502, failureClass: "http-5xx" },
    { status: 503, failureClass: "http-5xx" },
  ])(
    "preserves de-identified HTTP $status across both trip-record and locale entrypoints without retries or protected ops",
    async ({ status, failureClass }) => {
      const trip = await replayEntrypoint("trip-record", {
        kind: "http",
        status,
      });
      const locale = await replayEntrypoint("locale", {
        kind: "http",
        status,
      });

      expect(trip.caughtError?.message).toBe("probe-has-failed-checks");
      expect(locale.caughtError?.message).toBe("probe-has-failed-checks");
      expect(trip.report.status).toBe("fail");
      expect(locale.report.status).toBe("fail");

      // Preserve exact failure/pending statistics matching artifact 17382262902.
      expect(
        trip.report.checks.filter((c) => c.status === "pass"),
      ).toHaveLength(0);
      expect(
        trip.report.checks.filter((c) => c.status === "fail"),
      ).toHaveLength(2);
      expect(trip.report.pendingChecks).toEqual([
        "R11-access-audit-and-persistence",
      ]);

      expect(
        locale.report.checks.filter((c) => c.status === "pass"),
      ).toHaveLength(16);
      expect(
        locale.report.checks
          .filter((c) => c.status === "fail")
          .map((c) => c.check),
      ).toEqual([
        "viewer:locale-normal-ui-login",
        "exporter:locale-normal-ui-login",
        "matrix:route-state-receipt-completeness",
      ]);
      expect(locale.report.pendingChecks).toHaveLength(6);

      for (const role of ["viewer", "exporter"] as const) {
        const expected = {
          role,
          step: "password-login",
          httpStatus: status,
          hasHttpResponse: true,
          failureClass,
          reason: `normal-password-login-http-${status}`,
          status: "fail",
          ...CHECK_ENTRY_META,
        };
        const tripEntry = trip.report.checks.find(
          (c) => c.check === `${role}:normal-ui-login`,
        );
        const localeEntry = locale.report.checks.find(
          (c) => c.check === `${role}:locale-normal-ui-login`,
        );
        expect(tripEntry).toEqual({
          check: `${role}:normal-ui-login`,
          ...expected,
        });
        expect(localeEntry).toEqual({
          check: `${role}:locale-normal-ui-login`,
          ...expected,
        });
      }

      for (const [entrypoint, result] of [
        ["trip-record", trip],
        ["locale", locale],
      ] as const) {
        assertCheckTimingsValid(result.report);
        expect(result.observed.loginSubmitCount).toEqual({
          viewer: 1,
          exporter: 1,
        });
        expect(result.observed.contextClosed).toEqual({
          viewer: true,
          exporter: true,
        });
        expect(result.observed.protectedOps).toEqual([]);
        expect(result.observed.waitForUrlCalls).toEqual([]);
        expect(result.observed.forbiddenResponseReads).toEqual([]);
        assertNoSensitiveStrings(result.raw, result.report, entrypoint);
      }
    },
  );

  it("distinguishes missing HTTP response from non-200 HTTP responses and suppresses raw error text", async () => {
    const sensitiveDropError = `network failed for ${SYNTH_EMAIL} ${SYNTH_VIEWER_PASSWORD} ${SYNTH_BEARER} ${SYNTH_JWT}`;
    const trip = await replayEntrypoint("trip-record", {
      kind: "no-response",
      errorMessage: sensitiveDropError,
    });
    const locale = await replayEntrypoint("locale", {
      kind: "no-response",
      errorMessage: sensitiveDropError,
    });

    for (const role of ["viewer", "exporter"] as const) {
      const expected = {
        role,
        step: "password-login",
        httpStatus: null,
        hasHttpResponse: false,
        failureClass: "no-http-response",
        reason: "normal-password-login-no-http-response",
        status: "fail",
        ...CHECK_ENTRY_META,
      };
      expect(
        trip.report.checks.find((c) => c.check === `${role}:normal-ui-login`),
      ).toEqual({
        check: `${role}:normal-ui-login`,
        ...expected,
      });
      expect(
        locale.report.checks.find(
          (c) => c.check === `${role}:locale-normal-ui-login`,
        ),
      ).toEqual({
        check: `${role}:locale-normal-ui-login`,
        ...expected,
      });
    }

    for (const [entrypoint, result] of [
      ["trip-record", trip],
      ["locale", locale],
    ] as const) {
      assertCheckTimingsValid(result.report);
      expect(result.observed.loginSubmitCount).toEqual({
        viewer: 1,
        exporter: 1,
      });
      expect(result.observed.contextClosed).toEqual({
        viewer: true,
        exporter: true,
      });
      expect(result.observed.protectedOps).toEqual([]);
      expect(result.observed.forbiddenResponseReads).toEqual([]);
      assertNoSensitiveStrings(result.raw, result.report, entrypoint);
    }
  });

  it("re-sanitizes tampered login failure receipt payloads and strips sensitive fields", () => {
    const tampered = {
      loginFailureReceipt: {
        role: "admin",
        step: "arbitrary-step",
        httpStatus: 999,
        failureClass: "made-up",
        reason: `bad ${SYNTH_EMAIL} ${SYNTH_BEARER}`,
        password: SYNTH_VIEWER_PASSWORD,
        email: SYNTH_EMAIL,
        token: SYNTH_JWT,
        rawBody: SYNTH_RAW_BODY,
        headers: { cookie: SYNTH_COOKIE },
      },
    };
    const sanitized = tripModule.extractSafeLoginFailureReceipt(tampered);
    expect(sanitized).toEqual({
      role: "unknown",
      step: "open-role",
      httpStatus: null,
      hasHttpResponse: false,
      failureClass: "login-step-failed",
      reason: "native-browser-or-contract-check-failed",
    });
    expect(auditModule.findSensitiveReceiptLeaks(sanitized)).toEqual([]);
    expect(tripModule.extractSafeLoginFailureReceipt(new Error("plain"))).toBe(
      null,
    );
  });

  it("keeps the 200 normal path returning session bindings and recording pass receipts", async () => {
    const savedEmail = process.env.OPS_DEV_TEST_INVITEE_EMAIL;
    const savedPassword = process.env.OPS_DEV_AGENCY_VIEWER_PASSWORD;
    process.env.OPS_DEV_TEST_INVITEE_EMAIL = SYNTH_EMAIL;
    process.env.OPS_DEV_AGENCY_VIEWER_PASSWORD = SYNTH_VIEWER_PASSWORD;
    const observed: ObservedCalls = {
      loginSubmitCount: { viewer: 0, exporter: 0 },
      contextClosed: { viewer: false, exporter: false },
      protectedOps: [],
      forbiddenResponseReads: [],
      waitForUrlCalls: [],
    };
    try {
      const { createRoleContext } = createOfflineBrowser(
        "a".repeat(40),
        { kind: "http", status: 200 },
        observed,
      );
      const browser = {
        newContext: async () => createRoleContext(),
      };
      const recorded: Array<Record<string, unknown>> = [];
      const roleBindings: Record<string, unknown> = {};
      const record = async (
        label: string,
        action: () => Promise<Record<string, unknown>>,
      ) => {
        const facts = await action();
        const entry = { check: label, ...facts, status: "pass" };
        recorded.push(entry);
        return facts;
      };

      const opened = await tripModule.recordNormalRoleLogin({
        browser,
        role: "viewer",
        cfg: {
          origin: ORIGIN,
          runtimeSha: "a".repeat(40),
          fixture: { agencyId: AGENCY_ID },
        },
        record,
        label: "viewer:normal-ui-login",
        roleBindings,
      });

      expect(opened).not.toBeNull();
      expect(opened?.httpStatus).toBe(200);
      expect(roleBindings.viewer).toMatchObject({
        role: "viewer",
        agencyId: AGENCY_ID,
        principalId: "principal-viewer",
      });
      expect(recorded).toEqual([
        {
          check: "viewer:normal-ui-login",
          role: "viewer",
          step: "password-login",
          httpStatus: 200,
          hasHttpResponse: true,
          sessionBound: true,
          status: "pass",
        },
      ]);
      expect(observed.contextClosed.viewer).toBe(false);
      expect(observed.loginSubmitCount.viewer).toBe(1);
      expect(observed.waitForUrlCalls).toEqual([`${ORIGIN}/`]);
      expect(observed.protectedOps).toContain(
        "context.request.get:/api/auth/session",
      );
      expect(auditModule.findSensitiveReceiptLeaks(recorded)).toEqual([]);
    } finally {
      if (savedEmail === undefined)
        delete process.env.OPS_DEV_TEST_INVITEE_EMAIL;
      else process.env.OPS_DEV_TEST_INVITEE_EMAIL = savedEmail;
      if (savedPassword === undefined)
        delete process.env.OPS_DEV_AGENCY_VIEWER_PASSWORD;
      else process.env.OPS_DEV_AGENCY_VIEWER_PASSWORD = savedPassword;
    }
  });

  it("never leaks exception messages thrown by password fill(value) across both entrypoints", async () => {
    const trip = await replayEntrypoint("trip-record", {
      kind: "password-fill-throws-value",
    });
    const locale = await replayEntrypoint("locale", {
      kind: "password-fill-throws-value",
    });

    expect(trip.caughtError?.message).toBe("probe-has-failed-checks");
    expect(locale.caughtError?.message).toBe("probe-has-failed-checks");
    expect(trip.report.status).toBe("fail");
    expect(locale.report.status).toBe("fail");

    for (const role of ["viewer", "exporter"] as const) {
      const expected = {
        role,
        step: "password-login",
        httpStatus: null,
        hasHttpResponse: false,
        failureClass: "login-step-failed",
        reason: "native-browser-or-contract-check-failed",
        status: "fail",
        ...CHECK_ENTRY_META,
      };
      expect(
        trip.report.checks.find((c) => c.check === `${role}:normal-ui-login`),
      ).toEqual({
        check: `${role}:normal-ui-login`,
        ...expected,
      });
      expect(
        locale.report.checks.find(
          (c) => c.check === `${role}:locale-normal-ui-login`,
        ),
      ).toEqual({
        check: `${role}:locale-normal-ui-login`,
        ...expected,
      });
    }

    for (const [entrypoint, result] of [
      ["trip-record", trip],
      ["locale", locale],
    ] as const) {
      assertCheckTimingsValid(result.report);
      expect(result.raw).not.toContain(SYNTH_VIEWER_PASSWORD);
      expect(result.raw).not.toContain(SYNTH_EXPORTER_PASSWORD);
      expect(result.raw).not.toContain(SYNTH_EMAIL);
      expect(result.observed.loginSubmitCount).toEqual({
        viewer: 0,
        exporter: 0,
      });
      expect(result.observed.contextClosed).toEqual({
        viewer: true,
        exporter: true,
      });
      expect(result.observed.protectedOps).toEqual([]);
      expect(result.observed.waitForUrlCalls).toEqual([]);
      expect(result.observed.forbiddenResponseReads).toEqual([]);
      assertNoSensitiveStrings(result.raw, result.report, entrypoint);
    }
  });

  it("ignores arbitrary alphanumeric-hyphen reason inputs and derives reason strictly from trusted fields", () => {
    const cases: Array<{
      input: Record<string, unknown>;
      expected: LoginFailureReceipt;
    }> = [
      {
        input: {
          role: "viewer",
          step: "password-login",
          httpStatus: 403,
          failureClass: "http-403",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "password-login",
          httpStatus: 403,
          hasHttpResponse: true,
          failureClass: "http-403",
          reason: "normal-password-login-http-403",
        },
      },
      {
        input: {
          role: "exporter",
          step: "password-login",
          httpStatus: null,
          failureClass: "no-http-response",
          reason: SYNTH_EXPORTER_PASSWORD,
        },
        expected: {
          role: "exporter",
          step: "password-login",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "no-http-response",
          reason: "normal-password-login-no-http-response",
        },
      },
      {
        input: {
          role: "viewer",
          step: "credentials",
          httpStatus: null,
          failureClass: "credentials-missing",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "credentials",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "credentials-missing",
          reason: "existing-role-credentials-missing",
        },
      },
      {
        input: {
          role: "viewer",
          step: "password-login",
          httpStatus: null,
          failureClass: "login-step-failed",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "password-login",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "session-check",
          httpStatus: 503,
          failureClass: "login-step-failed",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "session-check",
          httpStatus: 503,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "http-503-expected-200",
        },
      },
      {
        input: {
          role: "viewer",
          step: "password-login",
          httpStatus: null,
          failureClass: "http-403",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "password-login",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
    ];

    for (const { input, expected } of cases) {
      const built = tripModule.buildDeidentifiedLoginFailureReceipt(input);
      const extracted = tripModule.extractSafeLoginFailureReceipt({
        loginFailureReceipt: input,
      });
      expect(built).toEqual(expected);
      expect(extracted).toEqual(expected);
      for (const serialized of [
        JSON.stringify(built),
        JSON.stringify(extracted),
      ]) {
        expect(serialized).not.toContain(SYNTH_VIEWER_PASSWORD);
        expect(serialized).not.toContain(SYNTH_EXPORTER_PASSWORD);
      }
    }
  });

  it("retains HTTP 403 evidence when waitForResponse resolves before submit click() rejects", async () => {
    const trip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 403,
      clickRejectAfterResponse: true,
    });
    const locale = await replayEntrypoint("locale", {
      kind: "http",
      status: 403,
      clickRejectAfterResponse: true,
    });

    expect(trip.caughtError?.message).toBe("probe-has-failed-checks");
    expect(locale.caughtError?.message).toBe("probe-has-failed-checks");
    expect(trip.report.status).toBe("fail");
    expect(locale.report.status).toBe("fail");

    for (const role of ["viewer", "exporter"] as const) {
      const expected = {
        role,
        step: "password-login",
        httpStatus: 403,
        hasHttpResponse: true,
        failureClass: "http-403",
        reason: "normal-password-login-http-403",
        status: "fail",
        ...CHECK_ENTRY_META,
      };
      expect(
        trip.report.checks.find((c) => c.check === `${role}:normal-ui-login`),
      ).toEqual({
        check: `${role}:normal-ui-login`,
        ...expected,
      });
      expect(
        locale.report.checks.find(
          (c) => c.check === `${role}:locale-normal-ui-login`,
        ),
      ).toEqual({
        check: `${role}:locale-normal-ui-login`,
        ...expected,
      });
    }

    for (const [entrypoint, result] of [
      ["trip-record", trip],
      ["locale", locale],
    ] as const) {
      assertCheckTimingsValid(result.report);
      expect(result.observed.loginSubmitCount).toEqual({
        viewer: 1,
        exporter: 1,
      });
      expect(result.observed.contextClosed).toEqual({
        viewer: true,
        exporter: true,
      });
      expect(result.observed.protectedOps).toEqual([]);
      expect(result.observed.waitForUrlCalls).toEqual([]);
      expect(result.observed.forbiddenResponseReads).toEqual([]);
      assertNoSensitiveStrings(result.raw, result.report, entrypoint);
    }
  });

  it("preserves original HTTP 403 receipt when context.close() rejects during cleanup", async () => {
    const trip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 403,
      contextCloseRejectMessage: SYNTH_VIEWER_PASSWORD,
    });
    const locale = await replayEntrypoint("locale", {
      kind: "http",
      status: 403,
      contextCloseRejectMessage: SYNTH_EXPORTER_PASSWORD,
    });

    expect(trip.caughtError?.message).toBe("probe-has-failed-checks");
    expect(locale.caughtError?.message).toBe("probe-has-failed-checks");
    expect(trip.report.status).toBe("fail");
    expect(locale.report.status).toBe("fail");

    for (const role of ["viewer", "exporter"] as const) {
      const expected = {
        role,
        step: "password-login",
        httpStatus: 403,
        hasHttpResponse: true,
        failureClass: "http-403",
        reason: "normal-password-login-http-403",
        status: "fail",
        ...CHECK_ENTRY_META,
      };
      expect(
        trip.report.checks.find((c) => c.check === `${role}:normal-ui-login`),
      ).toEqual({
        check: `${role}:normal-ui-login`,
        ...expected,
      });
      expect(
        locale.report.checks.find(
          (c) => c.check === `${role}:locale-normal-ui-login`,
        ),
      ).toEqual({
        check: `${role}:locale-normal-ui-login`,
        ...expected,
      });
    }

    for (const [entrypoint, result] of [
      ["trip-record", trip],
      ["locale", locale],
    ] as const) {
      assertCheckTimingsValid(result.report);
      expect(result.observed.loginSubmitCount).toEqual({
        viewer: 1,
        exporter: 1,
      });
      expect(result.observed.contextClosed).toEqual({
        viewer: true,
        exporter: true,
      });
      expect(result.observed.protectedOps).toEqual([]);
      expect(result.observed.waitForUrlCalls).toEqual([]);
      expect(result.observed.forbiddenResponseReads).toEqual([]);
      assertNoSensitiveStrings(result.raw, result.report, entrypoint);
    }
  });

  it("still fails and skips protected ops when HTTP 200 arrives but submit click() rejects", async () => {
    const trip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 200,
      clickRejectAfterResponse: true,
    });

    expect(trip.caughtError?.message).toBe("probe-has-failed-checks");
    expect(trip.report.status).toBe("fail");

    for (const role of ["viewer", "exporter"] as const) {
      expect(
        trip.report.checks.find((c) => c.check === `${role}:normal-ui-login`),
      ).toEqual({
        check: `${role}:normal-ui-login`,
        role,
        step: "password-login",
        httpStatus: 200,
        hasHttpResponse: true,
        failureClass: "login-step-failed",
        reason: "native-browser-or-contract-check-failed",
        status: "fail",
        ...CHECK_ENTRY_META,
      });
    }

    assertCheckTimingsValid(trip.report);
    expect(trip.observed.loginSubmitCount).toEqual({ viewer: 1, exporter: 1 });
    expect(trip.observed.contextClosed).toEqual({
      viewer: true,
      exporter: true,
    });
    expect(trip.observed.protectedOps).toEqual([]);
    expect(trip.observed.waitForUrlCalls).toEqual([]);
    expect(trip.observed.forbiddenResponseReads).toEqual([]);
    assertNoSensitiveStrings(trip.raw, trip.report, "trip-record");
  });

  it("preserves GET /login HTTP 503 status and distinguishes it from goto throw without copying error.message", async () => {
    const http503Trip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 200,
      visitLogin: { kind: "http", status: 503 },
    });
    const http503Locale = await replayEntrypoint("locale", {
      kind: "http",
      status: 200,
      visitLogin: { kind: "http", status: 503 },
    });

    for (const [entrypoint, result] of [
      ["trip-record", http503Trip],
      ["locale", http503Locale],
    ] as const) {
      expect(result.caughtError?.message).toBe("probe-has-failed-checks");
      expect(result.report.status).toBe("fail");
      for (const role of ["viewer", "exporter"] as const) {
        const label =
          entrypoint === "trip-record"
            ? `${role}:normal-ui-login`
            : `${role}:locale-normal-ui-login`;
        expect(result.report.checks.find((c) => c.check === label)).toEqual({
          check: label,
          role,
          step: "visit-login",
          httpStatus: 503,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "ui-http-200-required",
          status: "fail",
          ...CHECK_ENTRY_META,
        });
      }
      expect(result.observed.loginSubmitCount).toEqual({
        viewer: 0,
        exporter: 0,
      });
      expect(result.observed.contextClosed).toEqual({
        viewer: true,
        exporter: true,
      });
      expect(result.observed.protectedOps).toEqual([]);
      expect(result.observed.waitForUrlCalls).toEqual([]);
      expect(result.observed.forbiddenResponseReads).toEqual([]);
      assertNoSensitiveStrings(result.raw, result.report, entrypoint);
    }

    const gotoThrowCodeTrip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 200,
      visitLogin: {
        kind: "goto-throws",
        errorMessage: "ui-http-200-required",
      },
    });
    const gotoThrowCodeLocale = await replayEntrypoint("locale", {
      kind: "http",
      status: 200,
      visitLogin: {
        kind: "goto-throws",
        errorMessage: "ui-http-200-required",
      },
    });
    const gotoThrowSecretTrip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 200,
      visitLogin: {
        kind: "goto-throws",
        errorMessage: SYNTH_VIEWER_PASSWORD,
      },
    });
    const gotoThrowSecretLocale = await replayEntrypoint("locale", {
      kind: "http",
      status: 200,
      visitLogin: {
        kind: "goto-throws",
        errorMessage: SYNTH_EXPORTER_PASSWORD,
      },
    });

    for (const [entrypoint, result] of [
      ["trip-record", gotoThrowCodeTrip],
      ["locale", gotoThrowCodeLocale],
      ["trip-record", gotoThrowSecretTrip],
      ["locale", gotoThrowSecretLocale],
    ] as const) {
      expect(result.caughtError?.message).toBe("probe-has-failed-checks");
      expect(result.report.status).toBe("fail");
      for (const role of ["viewer", "exporter"] as const) {
        const label =
          entrypoint === "trip-record"
            ? `${role}:normal-ui-login`
            : `${role}:locale-normal-ui-login`;
        expect(result.report.checks.find((c) => c.check === label)).toEqual({
          check: label,
          role,
          step: "visit-login",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
          status: "fail",
          ...CHECK_ENTRY_META,
        });
      }
      expect(result.observed.loginSubmitCount).toEqual({
        viewer: 0,
        exporter: 0,
      });
      expect(result.observed.contextClosed).toEqual({
        viewer: true,
        exporter: true,
      });
      expect(result.observed.protectedOps).toEqual([]);
      expect(result.observed.waitForUrlCalls).toEqual([]);
      expect(result.observed.forbiddenResponseReads).toEqual([]);
      assertNoSensitiveStrings(result.raw, result.report, entrypoint);
    }
  });

  it.each([
    {
      name: "served UI SHA mismatch",
      visitLogin: { kind: "sha-mismatch" as const },
      expectedReason: "served-ui-sha-mismatch",
    },
    {
      name: "unexpected UI redirect",
      visitLogin: {
        kind: "unexpected-redirect" as const,
        pathname: "/dashboard",
      },
      expectedReason: "unexpected-ui-redirect",
    },
  ])(
    "preserves trusted visit-login 200 check code for $name across both entrypoints",
    async ({ visitLogin, expectedReason }) => {
      const trip = await replayEntrypoint("trip-record", {
        kind: "http",
        status: 200,
        visitLogin,
      });
      const locale = await replayEntrypoint("locale", {
        kind: "http",
        status: 200,
        visitLogin,
      });

      for (const [entrypoint, result] of [
        ["trip-record", trip],
        ["locale", locale],
      ] as const) {
        expect(result.caughtError?.message).toBe("probe-has-failed-checks");
        expect(result.report.status).toBe("fail");
        for (const role of ["viewer", "exporter"] as const) {
          const label =
            entrypoint === "trip-record"
              ? `${role}:normal-ui-login`
              : `${role}:locale-normal-ui-login`;
          expect(result.report.checks.find((c) => c.check === label)).toEqual({
            check: label,
            role,
            step: "visit-login",
            httpStatus: 200,
            hasHttpResponse: true,
            failureClass: "login-step-failed",
            reason: expectedReason,
            status: "fail",
            ...CHECK_ENTRY_META,
          });
        }
        expect(result.observed.loginSubmitCount).toEqual({
          viewer: 0,
          exporter: 0,
        });
        expect(result.observed.contextClosed).toEqual({
          viewer: true,
          exporter: true,
        });
        expect(result.observed.protectedOps).toEqual([]);
        expect(result.observed.waitForUrlCalls).toEqual([]);
        expect(result.observed.forbiddenResponseReads).toEqual([]);
        assertNoSensitiveStrings(result.raw, result.report, entrypoint);
      }
    },
  );

  it.each([
    {
      name: "session HTTP 503",
      session: { kind: "http" as const, status: 503 },
      expectedStep: "session-check",
      expectedStatus: 503,
      expectedReason: "http-503-expected-200",
    },
    {
      name: "session envelope null",
      session: { kind: "envelope-null" as const },
      expectedStep: "session-check",
      expectedStatus: 200,
      expectedReason: "api-envelope-object-required",
    },
    {
      name: "session envelope empty object",
      session: { kind: "envelope-empty" as const },
      expectedStep: "session-check",
      expectedStatus: 200,
      expectedReason: "api-data-envelope",
    },
    {
      name: "session json() throws check-code-like message",
      session: {
        kind: "json-throws" as const,
        errorMessage: "api-data-envelope",
      },
      expectedStep: "session-check",
      expectedStatus: 200,
      expectedReason: "native-browser-or-contract-check-failed",
    },
    {
      name: "session agency_id mismatch",
      session: { kind: "agency-mismatch" as const },
      expectedStep: "session-binding",
      expectedStatus: 200,
      expectedReason: "role-session-agency-binding",
    },
    {
      name: "session roles empty",
      session: { kind: "roles-empty" as const },
      expectedStep: "session-binding",
      expectedStatus: 200,
      expectedReason: "role-session-permissions",
    },
  ])(
    "preserves trusted fixed classification for $name across both entrypoints without protected agency ops",
    async ({ session, expectedStep, expectedStatus, expectedReason }) => {
      const trip = await replayEntrypoint("trip-record", {
        kind: "http",
        status: 200,
        session,
      });
      const locale = await replayEntrypoint("locale", {
        kind: "http",
        status: 200,
        session,
      });

      for (const [entrypoint, result] of [
        ["trip-record", trip],
        ["locale", locale],
      ] as const) {
        expect(result.caughtError?.message).toBe("probe-has-failed-checks");
        expect(result.report.status).toBe("fail");
        for (const role of ["viewer", "exporter"] as const) {
          const label =
            entrypoint === "trip-record"
              ? `${role}:normal-ui-login`
              : `${role}:locale-normal-ui-login`;
          expect(result.report.checks.find((c) => c.check === label)).toEqual({
            check: label,
            role,
            step: expectedStep,
            httpStatus: expectedStatus,
            hasHttpResponse: true,
            failureClass: "login-step-failed",
            reason: expectedReason,
            status: "fail",
            ...CHECK_ENTRY_META,
          });
        }
        expect(result.observed.loginSubmitCount).toEqual({
          viewer: 1,
          exporter: 1,
        });
        expect(result.observed.contextClosed).toEqual({
          viewer: true,
          exporter: true,
        });
        expect(result.observed.protectedOps).toEqual([
          `waitForURL:${ORIGIN}/`,
          "context.request.get:/api/auth/session",
          `waitForURL:${ORIGIN}/`,
          "context.request.get:/api/auth/session",
        ]);
        expect(
          result.observed.protectedOps.some((op) =>
            op.includes("/api/agency/"),
          ),
        ).toBe(false);
        expect(result.observed.forbiddenResponseReads).toEqual([]);
        assertNoSensitiveStrings(result.raw, result.report, entrypoint);
      }
    },
  );

  it("preserves trusted sensitive-field-detected-in-receipt reason when projected role binding contains sensitive value across both entrypoints", async () => {
    const trip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 200,
      session: { kind: "sensitive-principal-id" },
    });
    const locale = await replayEntrypoint("locale", {
      kind: "http",
      status: 200,
      session: { kind: "sensitive-principal-id" },
    });

    for (const [entrypoint, result] of [
      ["trip-record", trip],
      ["locale", locale],
    ] as const) {
      expect(result.caughtError?.message).toBe("probe-has-failed-checks");
      expect(result.report.status).toBe("fail");
      for (const role of ["viewer", "exporter"] as const) {
        const label =
          entrypoint === "trip-record"
            ? `${role}:normal-ui-login`
            : `${role}:locale-normal-ui-login`;
        expect(result.report.checks.find((c) => c.check === label)).toEqual({
          check: label,
          role,
          step: "session-binding",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "sensitive-field-detected-in-receipt",
          status: "fail",
          ...CHECK_ENTRY_META,
        });
      }
      expect(result.observed.loginSubmitCount).toEqual({
        viewer: 1,
        exporter: 1,
      });
      expect(result.observed.contextClosed).toEqual({
        viewer: true,
        exporter: true,
      });
      expect(result.observed.protectedOps).toEqual([
        `waitForURL:${ORIGIN}/`,
        "context.request.get:/api/auth/session",
        `waitForURL:${ORIGIN}/`,
        "context.request.get:/api/auth/session",
      ]);
      expect(
        result.observed.protectedOps.some((op) => op.includes("/api/agency/")),
      ).toBe(false);
      expect(result.observed.forbiddenResponseReads).toEqual([]);
      assertNoSensitiveStrings(result.raw, result.report, entrypoint);
    }
  });

  it("keeps 200 normal login passing when unprojected identity.email is present without leaking it", async () => {
    const savedEmail = process.env.OPS_DEV_TEST_INVITEE_EMAIL;
    const savedPassword = process.env.OPS_DEV_AGENCY_VIEWER_PASSWORD;
    process.env.OPS_DEV_TEST_INVITEE_EMAIL = SYNTH_EMAIL;
    process.env.OPS_DEV_AGENCY_VIEWER_PASSWORD = SYNTH_VIEWER_PASSWORD;
    const observed: ObservedCalls = {
      loginSubmitCount: { viewer: 0, exporter: 0 },
      contextClosed: { viewer: false, exporter: false },
      protectedOps: [],
      forbiddenResponseReads: [],
      waitForUrlCalls: [],
    };
    try {
      const { createRoleContext } = createOfflineBrowser(
        "a".repeat(40),
        {
          kind: "http",
          status: 200,
          session: { kind: "unprojected-sensitive-email" },
        },
        observed,
      );
      const browser = {
        newContext: async () => createRoleContext(),
      };
      const recorded: Array<Record<string, unknown>> = [];
      const roleBindings: Record<string, unknown> = {};
      const record = async (
        label: string,
        action: () => Promise<Record<string, unknown>>,
      ) => {
        const facts = await action();
        const entry = { check: label, ...facts, status: "pass" };
        recorded.push(entry);
        return facts;
      };

      const opened = await tripModule.recordNormalRoleLogin({
        browser,
        role: "viewer",
        cfg: {
          origin: ORIGIN,
          runtimeSha: "a".repeat(40),
          fixture: { agencyId: AGENCY_ID },
        },
        record,
        label: "viewer:normal-ui-login",
        roleBindings,
      });

      expect(opened).not.toBeNull();
      expect(opened?.httpStatus).toBe(200);
      expect(roleBindings.viewer).toMatchObject({
        role: "viewer",
        agencyId: AGENCY_ID,
        principalId: "principal-viewer",
      });
      expect("email" in (roleBindings.viewer as Record<string, unknown>)).toBe(
        false,
      );
      expect(recorded).toEqual([
        {
          check: "viewer:normal-ui-login",
          role: "viewer",
          step: "password-login",
          httpStatus: 200,
          hasHttpResponse: true,
          sessionBound: true,
          status: "pass",
        },
      ]);
      expect(observed.contextClosed.viewer).toBe(false);
      expect(observed.loginSubmitCount.viewer).toBe(1);
      expect(
        auditModule.findSensitiveReceiptLeaks(roleBindings.viewer),
      ).toEqual([]);
      expect(auditModule.findSensitiveReceiptLeaks(recorded)).toEqual([]);
      expect(JSON.stringify({ roleBindings, recorded })).not.toContain(
        SYNTH_EMAIL,
      );
    } finally {
      if (savedEmail === undefined)
        delete process.env.OPS_DEV_TEST_INVITEE_EMAIL;
      else process.env.OPS_DEV_TEST_INVITEE_EMAIL = savedEmail;
      if (savedPassword === undefined)
        delete process.env.OPS_DEV_AGENCY_VIEWER_PASSWORD;
      else process.env.OPS_DEV_AGENCY_VIEWER_PASSWORD = savedPassword;
    }
  });

  it("keeps generic reason when external goto or session.json throws sensitive-field-detected-in-receipt across both entrypoints", async () => {
    const gotoTrip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 200,
      visitLogin: {
        kind: "goto-throws",
        errorMessage: "sensitive-field-detected-in-receipt",
      },
    });
    const gotoLocale = await replayEntrypoint("locale", {
      kind: "http",
      status: 200,
      visitLogin: {
        kind: "goto-throws",
        errorMessage: "sensitive-field-detected-in-receipt",
      },
    });

    for (const [entrypoint, result] of [
      ["trip-record", gotoTrip],
      ["locale", gotoLocale],
    ] as const) {
      expect(result.caughtError?.message).toBe("probe-has-failed-checks");
      expect(result.report.status).toBe("fail");
      for (const role of ["viewer", "exporter"] as const) {
        const label =
          entrypoint === "trip-record"
            ? `${role}:normal-ui-login`
            : `${role}:locale-normal-ui-login`;
        expect(result.report.checks.find((c) => c.check === label)).toEqual({
          check: label,
          role,
          step: "visit-login",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
          status: "fail",
          ...CHECK_ENTRY_META,
        });
      }
      expect(result.observed.loginSubmitCount).toEqual({
        viewer: 0,
        exporter: 0,
      });
      expect(result.observed.contextClosed).toEqual({
        viewer: true,
        exporter: true,
      });
      expect(result.observed.protectedOps).toEqual([]);
      expect(result.observed.waitForUrlCalls).toEqual([]);
      expect(result.observed.forbiddenResponseReads).toEqual([]);
      assertNoSensitiveStrings(result.raw, result.report, entrypoint);
    }

    const jsonTrip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 200,
      session: {
        kind: "json-throws",
        errorMessage: "sensitive-field-detected-in-receipt",
      },
    });
    const jsonLocale = await replayEntrypoint("locale", {
      kind: "http",
      status: 200,
      session: {
        kind: "json-throws",
        errorMessage: "sensitive-field-detected-in-receipt",
      },
    });

    for (const [entrypoint, result] of [
      ["trip-record", jsonTrip],
      ["locale", jsonLocale],
    ] as const) {
      expect(result.caughtError?.message).toBe("probe-has-failed-checks");
      expect(result.report.status).toBe("fail");
      for (const role of ["viewer", "exporter"] as const) {
        const label =
          entrypoint === "trip-record"
            ? `${role}:normal-ui-login`
            : `${role}:locale-normal-ui-login`;
        expect(result.report.checks.find((c) => c.check === label)).toEqual({
          check: label,
          role,
          step: "session-check",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
          status: "fail",
          ...CHECK_ENTRY_META,
        });
      }
      expect(result.observed.loginSubmitCount).toEqual({
        viewer: 1,
        exporter: 1,
      });
      expect(result.observed.contextClosed).toEqual({
        viewer: true,
        exporter: true,
      });
      expect(result.observed.protectedOps).toEqual([
        `waitForURL:${ORIGIN}/`,
        "context.request.get:/api/auth/session",
        `waitForURL:${ORIGIN}/`,
        "context.request.get:/api/auth/session",
      ]);
      expect(
        result.observed.protectedOps.some((op) => op.includes("/api/agency/")),
      ).toBe(false);
      expect(result.observed.forbiddenResponseReads).toEqual([]);
      assertNoSensitiveStrings(result.raw, result.report, entrypoint);
    }
  });

  it("validates trusted step+status checkCode pairs and rejects tampered/cross-step codes", () => {
    const allowedKeys = [
      "role",
      "step",
      "httpStatus",
      "hasHttpResponse",
      "failureClass",
      "reason",
    ];
    const cases: Array<{
      input: Record<string, unknown>;
      expected: LoginFailureReceipt;
    }> = [
      {
        input: {
          role: "viewer",
          step: "visit-login",
          httpStatus: 503,
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "visit-login",
          httpStatus: 503,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "ui-http-200-required",
        },
      },
      {
        input: {
          role: "exporter",
          step: "visit-login",
          httpStatus: 503,
          checkCode: SYNTH_EXPORTER_PASSWORD,
          reason: SYNTH_EXPORTER_PASSWORD,
        },
        expected: {
          role: "exporter",
          step: "visit-login",
          httpStatus: 503,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "ui-http-200-required",
        },
      },
      {
        input: {
          role: "viewer",
          step: "visit-login",
          httpStatus: 200,
          checkCode: "served-ui-sha-mismatch",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "visit-login",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "served-ui-sha-mismatch",
        },
      },
      {
        input: {
          role: "exporter",
          step: "visit-login",
          httpStatus: 200,
          checkCode: "unexpected-ui-redirect",
          reason: SYNTH_EXPORTER_PASSWORD,
        },
        expected: {
          role: "exporter",
          step: "visit-login",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "unexpected-ui-redirect",
        },
      },
      {
        input: {
          role: "viewer",
          step: "switch-language",
          httpStatus: null,
          checkCode: "language-switch-not-handled",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "switch-language",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "login-step-failed",
          reason: "language-switch-not-handled",
        },
      },
      {
        input: {
          role: "viewer",
          step: "session-check",
          httpStatus: 200,
          checkCode: "api-envelope-object-required",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "session-check",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "api-envelope-object-required",
        },
      },
      {
        input: {
          role: "exporter",
          step: "session-check",
          httpStatus: 200,
          checkCode: "api-data-envelope",
          reason: SYNTH_EXPORTER_PASSWORD,
        },
        expected: {
          role: "exporter",
          step: "session-check",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "api-data-envelope",
        },
      },
      {
        input: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 200,
          checkCode: "role-session-agency-binding",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "role-session-agency-binding",
        },
      },
      {
        input: {
          role: "exporter",
          step: "session-binding",
          httpStatus: 200,
          checkCode: "role-session-permissions",
          reason: SYNTH_EXPORTER_PASSWORD,
        },
        expected: {
          role: "exporter",
          step: "session-binding",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "role-session-permissions",
        },
      },
      {
        input: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 200,
          checkCode: "sensitive-field-detected-in-receipt",
          reason: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "sensitive-field-detected-in-receipt",
        },
      },
      // Invalid / tampered / cross-step combinations
      {
        input: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 200,
          reason: "sensitive-field-detected-in-receipt",
        },
        expected: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "visit-login",
          httpStatus: 200,
          checkCode: "sensitive-field-detected-in-receipt",
        },
        expected: {
          role: "viewer",
          step: "visit-login",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "session-check",
          httpStatus: 200,
          checkCode: "sensitive-field-detected-in-receipt",
        },
        expected: {
          role: "viewer",
          step: "session-check",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "session-binding",
          httpStatus: null,
          checkCode: "sensitive-field-detected-in-receipt",
        },
        expected: {
          role: "viewer",
          step: "session-binding",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 503,
          checkCode: "sensitive-field-detected-in-receipt",
        },
        expected: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 503,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "visit-login",
          httpStatus: 200,
          checkCode: "ui-http-200-required",
        },
        expected: {
          role: "viewer",
          step: "visit-login",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "visit-login",
          httpStatus: null,
          checkCode: "served-ui-sha-mismatch",
        },
        expected: {
          role: "viewer",
          step: "visit-login",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 200,
          checkCode: SYNTH_VIEWER_PASSWORD,
        },
        expected: {
          role: "viewer",
          step: "session-binding",
          httpStatus: 200,
          hasHttpResponse: true,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "password-login",
          httpStatus: null,
          checkCode: "role-session-agency-binding",
        },
        expected: {
          role: "viewer",
          step: "password-login",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
      {
        input: {
          role: "viewer",
          step: "session-check",
          httpStatus: null,
          checkCode: "api-data-envelope",
        },
        expected: {
          role: "viewer",
          step: "session-check",
          httpStatus: null,
          hasHttpResponse: false,
          failureClass: "login-step-failed",
          reason: "native-browser-or-contract-check-failed",
        },
      },
    ];

    for (const { input, expected } of cases) {
      const built = tripModule.buildDeidentifiedLoginFailureReceipt(input);
      const extracted = tripModule.extractSafeLoginFailureReceipt({
        loginFailureReceipt: input,
      });
      expect(built).toEqual(expected);
      expect(extracted).toEqual(expected);
      expect(Object.keys(built)).toEqual(allowedKeys);
      expect(Object.keys(extracted ?? {})).toEqual(allowedKeys);
      for (const serialized of [
        JSON.stringify(built),
        JSON.stringify(extracted),
      ]) {
        expect(serialized).not.toContain(SYNTH_VIEWER_PASSWORD);
        expect(serialized).not.toContain(SYNTH_EXPORTER_PASSWORD);
      }
    }
  });

  it("removes the old status-losing failure check and routes locale through recordNormalRoleLogin", () => {
    const tripSource = readFileSync(resolve(__dirname, tripProbePath), "utf8");
    const localeSource = readFileSync(
      resolve(__dirname, localeProbePath),
      "utf8",
    );
    expect(tripSource).not.toContain("normal-password-login-failed");
    expect(localeSource).toContain("recordNormalRoleLogin");
    expect(localeSource).not.toContain("openRole(");
  });

  it("keeps login failure receipt fields unchanged while attaching timing and failureOrigin on the check entry, and never echoes hyphenated fake secrets in non-login steps", async () => {
    const trip = await replayEntrypoint("trip-record", {
      kind: "http",
      status: 429,
    });
    assertCheckTimingsValid(trip.report);
    const loginCheck = trip.report.checks.find(
      (c) => c.check === "viewer:normal-ui-login",
    );
    expect(loginCheck).toMatchObject({
      role: "viewer",
      step: "password-login",
      httpStatus: 429,
      hasHttpResponse: true,
      failureClass: "http-429",
      reason: "normal-password-login-http-429",
      status: "fail",
      failureOrigin: "independent",
    });
    expect(typeof loginCheck?.startedOffsetMs).toBe("number");
    expect(typeof loginCheck?.durationMs).toBe("number");

    // Non-login fake secret check via direct buildDeidentifiedLoginFailureReceipt still returns generic code.
    expect(
      tripModule.buildDeidentifiedLoginFailureReceipt({
        role: "exporter",
        step: "open-role",
        httpStatus: null,
        reason: SYNTH_EXPORTER_PASSWORD,
      }),
    ).toEqual({
      role: "exporter",
      step: "open-role",
      httpStatus: null,
      hasHttpResponse: false,
      failureClass: "login-step-failed",
      reason: "native-browser-or-contract-check-failed",
    });
  });
});
