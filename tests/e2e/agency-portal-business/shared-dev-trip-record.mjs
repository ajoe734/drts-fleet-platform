// Shared Cloud Run only. No seeds, invitation creation, mocks or local servers.
// Export creation is the sole controlled business write, scoped to one existing
// synthetic record. Artifacts contain identifiers/checks/hashes, never CSV/PII,
// credentials, signed URLs, screenshots, traces or browser storage.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import {
  assertNoSensitiveReceiptFields,
  buildExporterExportReceipt,
  buildViewerExportRefusalReceipt,
  evaluateAgencyAccessAuditEvidence,
  evaluatePlatformAdminAuditCheck,
  extractDeidentifiedRoleBinding,
  extractProvenRequestId,
  findSensitiveReceiptLeaks,
  parseStrictIsoTimestampMs,
} from "./shared-dev-access-audit.mjs";

export const OUT = ".artifacts/agency-shared";
const PROJECT = "drts-dev-devcc-20260825";
const REGION = "us-central1";
// Existing fictional agency used by the authorized Nov 19 hosted probes.
const AGENCY = "agency_1f1710fc6d5041e785f9ed529d2fcdd0";
const TRUSTED_CHECK_CODE = Symbol("trustedCheckCode");
const OBSERVED_HTTP_STATUS = Symbol("observedHttpStatus");
export const check = (condition, code) => {
  if (!condition) {
    const error = new Error(code);
    if (typeof code === "string") {
      Object.defineProperty(error, TRUSTED_CHECK_CODE, {
        value: code,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
    throw error;
  }
};
export function assertHttpStatus(response, expectedStatus, code) {
  const actual = readResponseHttpStatus(response);
  if (actual !== expectedStatus) {
    const error = new Error(code);
    if (typeof code === "string") {
      Object.defineProperty(error, TRUSTED_CHECK_CODE, {
        value: code,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
    if (actual !== null) {
      Object.defineProperty(error, OBSERVED_HTTP_STATUS, {
        value: actual,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
    throw error;
  }
}
export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
const LOCALE_REDIRECT_BOUNCE_CHECK_RE =
  /^matrix:redirect-uri-bounce:[A-Za-z0-9_-]+$/;
const LOCALE_SAFE_CHECK_PATH_RE =
  /^checks\[(\d+)\]\.(cookieValue|noSessionCookie|token)$/;

function isLocaleProbeName(name) {
  return (
    name === "locale" ||
    (typeof name === "string" && /^locale-[a-z0-9-]+$/.test(name))
  );
}

function isSafeLocaleMatrixCheckField(label, field, entry) {
  if (!entry || typeof entry !== "object") return false;
  if (field === "cookieValue") {
    return (
      label === "matrix:illegal-locale-cookie-fallback" &&
      entry.cookieValue === "fr"
    );
  }
  if (field === "noSessionCookie") {
    return (
      typeof label === "string" &&
      LOCALE_REDIRECT_BOUNCE_CHECK_RE.test(label) &&
      entry.noSessionCookie === true
    );
  }
  if (field === "token") {
    return (
      label === "matrix:invite-token-preserved-across-locale" &&
      entry.token === "matrix-harness-placeholder-token" &&
      entry.syntheticPlaceholderToken === true
    );
  }
  return false;
}

function hasDisallowedReceiptLeaks(name, value, { checkLabel } = {}) {
  const leaks = findSensitiveReceiptLeaks(value);
  if (!isLocaleProbeName(name)) return leaks.length > 0;
  return leaks.some((leak) => {
    if (leak.kind !== "forbidden-key") return true;
    const path = String(leak.path ?? "");
    if (typeof checkLabel === "string") {
      if (
        path !== "cookieValue" &&
        path !== "noSessionCookie" &&
        path !== "token"
      ) {
        return true;
      }
      return !isSafeLocaleMatrixCheckField(checkLabel, path, value);
    }
    const match = LOCALE_SAFE_CHECK_PATH_RE.exec(path);
    if (!match) return true;
    const idx = Number(match[1]);
    const field = match[2];
    const entry = Array.isArray(value?.checks) ? value.checks[idx] : null;
    return !isSafeLocaleMatrixCheckField(entry?.check, field, entry);
  });
}

export const save = (name, value) => {
  if (hasDisallowedReceiptLeaks(name, value)) {
    throw new Error("sensitive-field-detected-in-receipt");
  }
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/${name}.json`, `${JSON.stringify(value, null, 2)}\n`);
};

const FIXTURE_KEYS = [
  "agencyId",
  "recordId",
  "orderId",
  "tripId",
  "serviceDate",
];
const SECOND_FIXTURE_KEYS = [
  "secondFixture",
  "secondaryFixture",
  "nullCollectedFixture",
];
const FOREIGN_EXPORT_KEYS = ["agencyId", "jobId"];
const isFixtureId = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value);

export function validateSingleFixture(fixture) {
  check(
    Boolean(fixture) && typeof fixture === "object" && !Array.isArray(fixture),
    "fixture-fields",
  );
  check(
    Object.keys(fixture).sort().join() === [...FIXTURE_KEYS].sort().join(),
    "fixture-fields",
  );
  check(fixture.agencyId === AGENCY, "existing-fictional-agency-only");
  for (const key of ["recordId", "orderId", "tripId"])
    check(isFixtureId(fixture[key]), "fixture-id");
  check(
    typeof fixture.serviceDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(fixture.serviceDate) &&
      new Date(`${fixture.serviceDate}T00:00:00Z`)
        .toISOString()
        .slice(0, 10) === fixture.serviceDate,
    "fixture-date",
  );
  assertNoSensitiveReceiptFields(fixture);
  return {
    agencyId: fixture.agencyId,
    recordId: fixture.recordId,
    orderId: fixture.orderId,
    tripId: fixture.tripId,
    serviceDate: fixture.serviceDate,
  };
}

// The declared agency only labels the input: the API answers every job the
// exporter did not create with the same code, so it cannot confirm the owner.
function validateForeignExportJob(job, ownAgencyId) {
  check(
    Boolean(job) &&
      typeof job === "object" &&
      !Array.isArray(job) &&
      Object.keys(job).sort().join() === FOREIGN_EXPORT_KEYS.join(),
    "foreign-export-fields",
  );
  for (const key of FOREIGN_EXPORT_KEYS)
    check(isFixtureId(job[key]), "fixture-id");
  check(job.agencyId !== ownAgencyId, "foreign-export-agency-must-differ");
  assertNoSensitiveReceiptFields(job);
  return { agencyId: job.agencyId, jobId: job.jobId };
}

export function parseFixtureInput(raw) {
  let parsed = JSON.parse(raw);
  check(Boolean(parsed) && typeof parsed === "object", "fixture-fields");
  let foreignInput = null;
  if (!Array.isArray(parsed)) {
    const { foreignExportJob = null, ...fixtures } = parsed;
    foreignInput = foreignExportJob;
    parsed = fixtures;
  }
  let primary;
  let secondFixture = null;
  if (Array.isArray(parsed)) {
    check(parsed.length === 1 || parsed.length === 2, "fixture-fields");
    primary = validateSingleFixture(parsed[0]);
    if (parsed.length === 2 && parsed[1] != null)
      secondFixture = validateSingleFixture(parsed[1]);
  } else if ("primary" in parsed || "fixture" in parsed) {
    const keys = Object.keys(parsed);
    const primaryKeys = keys.filter(
      (key) => key === "primary" || key === "fixture",
    );
    const secondKeys = keys.filter((key) =>
      ["secondary", ...SECOND_FIXTURE_KEYS].includes(key),
    );
    check(
      primaryKeys.length === 1 &&
        secondKeys.length <= 1 &&
        primaryKeys.length + secondKeys.length === keys.length,
      "fixture-fields",
    );
    primary = validateSingleFixture(parsed[primaryKeys[0]]);
    if (secondKeys.length === 1 && parsed[secondKeys[0]] != null)
      secondFixture = validateSingleFixture(parsed[secondKeys[0]]);
  } else {
    const secondKeys = Object.keys(parsed).filter((key) =>
      SECOND_FIXTURE_KEYS.includes(key),
    );
    check(secondKeys.length <= 1, "fixture-fields");
    const rest = { ...parsed };
    for (const key of secondKeys) delete rest[key];
    primary = validateSingleFixture(rest);
    if (secondKeys.length === 1 && parsed[secondKeys[0]] != null)
      secondFixture = validateSingleFixture(parsed[secondKeys[0]]);
  }
  if (secondFixture) {
    check(
      secondFixture.agencyId === primary.agencyId,
      "existing-fictional-agency-only",
    );
    check(
      secondFixture.recordId !== primary.recordId &&
        secondFixture.orderId !== primary.orderId &&
        secondFixture.tripId !== primary.tripId,
      "distinct-second-fixture-required",
    );
  }
  return {
    fixture: primary,
    secondFixture,
    ...(foreignInput === null
      ? {}
      : {
          foreignExportJob: validateForeignExportJob(
            foreignInput,
            primary.agencyId,
          ),
        }),
  };
}

export function validateFixture(raw) {
  return parseFixtureInput(raw).fixture;
}

export function config(env = process.env) {
  check(env.GITHUB_ACTIONS === "true", "hosted-runner-required");
  check(
    /^[a-f0-9]{40}$/.test(env.EXPECTED_DEFINITION_SHA ?? "") &&
      /^[a-f0-9]{40}$/.test(env.EXPECTED_RUNTIME_SHA ?? ""),
    "immutable-shas-required",
  );
  check(
    env.EXPECTED_DEFINITION_SHA === env.GITHUB_SHA &&
      execFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim() === env.GITHUB_SHA,
    "checkout-definition-mismatch",
  );
  check(
    env.DEV_GCP_PROJECT_ID === PROJECT && env.DEV_GCP_REGION === REGION,
    "live-dev-target-mismatch",
  );
  const parsed = parseFixtureInput(env.AGENCY_SHARED_FIXTURE ?? "");
  return {
    definitionSha: env.GITHUB_SHA,
    runtimeSha: env.EXPECTED_RUNTIME_SHA,
    fixture: parsed.fixture,
    ...(parsed.secondFixture ? { secondFixture: parsed.secondFixture } : {}),
    ...(parsed.foreignExportJob
      ? { foreignExportJob: parsed.foreignExportJob }
      : {}),
  };
}

export function serviceBinding(service, deployed, name, runtimeSha) {
  const status = service.status;
  const revision = status.latestReadyRevisionName;
  check(
    revision && revision === status.latestCreatedRevisionName,
    "runtime-not-ready",
  );
  check(
    status.traffic?.length === 1 &&
      status.traffic[0].percent === 100 &&
      status.traffic[0].revisionName === revision,
    "runtime-split-or-stale-traffic",
  );
  check(
    new RegExp(`^https://${name}-[a-z0-9-]+\\.a\\.run\\.app$`).test(status.url),
    "runtime-origin",
  );
  const env = deployed.spec.containers[0].env;
  check(
    env.some(
      (item) => item.name === "DRTS_CANDIDATE_SHA" && item.value === runtimeSha,
    ),
    "runtime-sha-mismatch",
  );
  return { origin: status.url, revision, runtimeSha };
}

function runtime(phase) {
  const cfg = config();
  const cloud = (kind, name) =>
    JSON.parse(
      execFileSync(
        "gcloud",
        [
          "run",
          kind,
          "describe",
          name,
          `--project=${PROJECT}`,
          `--region=${REGION}`,
          "--format=json",
        ],
        { encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
  const services = {};
  for (const [role, name] of [
    ["api", "drts-dev-api"],
    ["agency", "drts-dev-agency-portal-web"],
  ]) {
    const service = cloud("services", name);
    services[role] = serviceBinding(
      service,
      cloud("revisions", service.status.latestReadyRevisionName),
      name,
      cfg.runtimeSha,
    );
  }
  const snapshot = {
    ...cfg,
    phase,
    services,
    observedAt: new Date().toISOString(),
  };
  save(`runtime-${phase}`, snapshot);
  if (phase === "after") {
    const before = JSON.parse(
      readFileSync(`${OUT}/runtime-before.json`, "utf8"),
    );
    check(
      JSON.stringify(before.services) === JSON.stringify(services),
      "runtime-changed-during-probes",
    );
  }
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `agency_origin=${services.agency.origin}\napi_origin=${services.api.origin}\n`,
    );
}

export async function body(response, status = 200) {
  assertHttpStatus(
    response,
    status,
    `http-${readResponseHttpStatus(response) ?? "unknown"}-expected-${status}`,
  );
  const envelope = await response.json();
  check(
    Boolean(envelope) &&
      typeof envelope === "object" &&
      !Array.isArray(envelope),
    "api-envelope-object-required",
  );
  if (status >= 400) {
    check(envelope.data === undefined, "api-error-envelope-unexpected-data");
    return envelope;
  }
  check(envelope.data != null && !envelope.error, "api-data-envelope");
  return envelope.data;
}

export async function readApiResponse(
  response,
  status = 200,
  { forwardedToApi = false } = {},
) {
  assertHttpStatus(
    response,
    status,
    `http-${readResponseHttpStatus(response) ?? "unknown"}-expected-${status}`,
  );
  const envelope = await response.json();
  check(
    Boolean(envelope) &&
      typeof envelope === "object" &&
      !Array.isArray(envelope),
    "api-envelope-object-required",
  );
  if (status < 400) {
    check(envelope.data != null && !envelope.error, "api-data-envelope");
  } else {
    check(envelope.data === undefined, "api-error-envelope-unexpected-data");
  }
  const reqHeaders =
    typeof response.request === "function"
      ? (response.request()?.headers?.() ?? {})
      : {};
  const sentRequestId =
    reqHeaders["x-request-id"] ?? reqHeaders["X-Request-Id"] ?? null;
  const responseHeaders =
    typeof response.headers === "function" ? (response.headers() ?? {}) : {};
  const requestIdInfo = extractProvenRequestId({
    sentRequestId,
    forwardedToApi,
    responseHeaders,
    responseEnvelope: envelope,
    status,
  });
  const nestedErrorCode =
    envelope?.error &&
    typeof envelope.error === "object" &&
    !Array.isArray(envelope.error) &&
    typeof envelope.error.code === "string" &&
    envelope.error.code.trim()
      ? envelope.error.code.trim()
      : null;
  const flatProxyErrorCode =
    typeof envelope?.error === "string" && envelope.error.trim()
      ? envelope.error.trim()
      : null;
  const errorCode = nestedErrorCode ?? flatProxyErrorCode;
  const errorEnvelopeFormat =
    nestedErrorCode !== null
      ? "api-error-object"
      : flatProxyErrorCode !== null
        ? "flat-proxy-error-string"
        : "missing";
  return {
    status,
    envelope,
    data: status >= 400 ? null : envelope.data,
    errorCode,
    errorEnvelopeFormat,
    requestIdInfo,
    observedAt: new Date().toISOString(),
  };
}

export async function visit(page, path, cfg, { onResponse } = {}) {
  const response = await page.goto(`${cfg.origin}${path}`, {
    waitUntil: "load",
  });
  if (typeof onResponse === "function") {
    onResponse(response);
  }
  assertHttpStatus(response, 200, "ui-http-200-required");
  check(
    response.headers()["x-drts-candidate-sha"] === cfg.runtimeSha,
    "served-ui-sha-mismatch",
  );
  check(
    new URL(page.url()).pathname === new URL(path, cfg.origin).pathname,
    "unexpected-ui-redirect",
  );
  return response;
}

export async function clickResponse(page, path, method, click) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === `/api/agency/${path}` &&
        res.request().method() === method,
    ),
    click(),
  ]);
  return response;
}

export async function openContext(browser, cfg) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
    timezoneId: "UTC",
    acceptDownloads: true,
  });
  // Attach the service-specific WIF token only to the exact Cloud Run origin;
  // never forward it to a signed artifact URL or any other origin.
  if (process.env.AGENCY_ID_TOKEN)
    await context.route("**/*", async (route) => {
      if (new URL(route.request().url()).origin !== cfg.origin)
        return route.continue();
      // Forward the real response without following redirects in the credentialed
      // transport. The browser follows Location as a new, separately scoped hop.
      let response;
      try {
        response = await route.fetch({
          maxRedirects: 0,
          timeout: 60000,
          headers: {
            ...route.request().headers(),
            "X-Serverless-Authorization": `Bearer ${process.env.AGENCY_ID_TOKEN}`,
          },
        });
      } catch {
        // A background asset (e.g. a Next chunk) can still be in flight when a
        // check closes its context; route.fetch then rejects with
        // TargetClosedError inside this callback, which Node treats as an
        // unhandled rejection and kills the probe before it saves results
        // (shared_agency run 45317005708). Abort that request instead; a fetch
        // failure while the page is alive still surfaces as a failed check.
        await route.abort().catch(() => {});
        return;
      }
      await route.fulfill({ response }).catch(() => {});
    });
  context.setDefaultTimeout(30000);
  context.setDefaultNavigationTimeout(60000);
  return context;
}

// Next.js App Router mounts a visually hidden live region
// (#__next-route-announcer__, role="alert") in an open shadow root of every
// hydrated page, and Playwright's role engine counts it. The portal renders
// its own alerts inside <main>, so only those are page alerts.
export const pageAlerts = (page) => page.locator("main").getByRole("alert");

// A click that lands before React hydrates the server-rendered language switch
// is dropped; through the credentialed Cloud Run route, scripts load slowly
// enough after a domcontentloaded reload for that to happen. A handled click
// sets <html lang> synchronously, so retry only while lang is unchanged (the
// switch's label flips once handled, so a late retry cannot toggle it back).
export async function switchLanguage(page, label, lang) {
  const html = page.locator("html");
  const deadline = Date.now() + 30000;
  for (;;) {
    if ((await html.getAttribute("lang")) === lang) return;
    try {
      await page
        .getByRole("button", { name: label, exact: true })
        .click({ timeout: 5000 });
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    for (let i = 0; i < 20; i++) {
      if ((await html.getAttribute("lang")) === lang) return;
      await page.waitForTimeout(100);
    }
    check(Date.now() <= deadline, "language-switch-not-handled");
  }
}

export const LOGIN_FAILURE_CLASSES = Object.freeze({
  HTTP_401: "http-401",
  HTTP_403: "http-403",
  HTTP_429: "http-429",
  HTTP_5XX: "http-5xx",
  HTTP_4XX: "http-4xx",
  HTTP_3XX: "http-3xx",
  HTTP_NON_200: "http-non-200",
  NO_HTTP_RESPONSE: "no-http-response",
  CREDENTIALS_MISSING: "credentials-missing",
  LOGIN_STEP_FAILED: "login-step-failed",
});

export const LOGIN_CHECK_CODES = Object.freeze({
  UI_HTTP_200_REQUIRED: "ui-http-200-required",
  SERVED_UI_SHA_MISMATCH: "served-ui-sha-mismatch",
  UNEXPECTED_UI_REDIRECT: "unexpected-ui-redirect",
  LANGUAGE_SWITCH_NOT_HANDLED: "language-switch-not-handled",
  API_ENVELOPE_OBJECT_REQUIRED: "api-envelope-object-required",
  API_DATA_ENVELOPE: "api-data-envelope",
  ROLE_SESSION_AGENCY_BINDING: "role-session-agency-binding",
  ROLE_SESSION_PERMISSIONS: "role-session-permissions",
  SENSITIVE_FIELD_DETECTED_IN_RECEIPT: "sensitive-field-detected-in-receipt",
});

const VISIT_LOGIN_200_CHECK_CODES = new Set([
  LOGIN_CHECK_CODES.SERVED_UI_SHA_MISMATCH,
  LOGIN_CHECK_CODES.UNEXPECTED_UI_REDIRECT,
]);
const SESSION_CHECK_200_CHECK_CODES = new Set([
  LOGIN_CHECK_CODES.API_ENVELOPE_OBJECT_REQUIRED,
  LOGIN_CHECK_CODES.API_DATA_ENVELOPE,
]);
const SESSION_BINDING_200_CHECK_CODES = new Set([
  LOGIN_CHECK_CODES.ROLE_SESSION_AGENCY_BINDING,
  LOGIN_CHECK_CODES.ROLE_SESSION_PERMISSIONS,
  LOGIN_CHECK_CODES.SENSITIVE_FIELD_DETECTED_IN_RECEIPT,
]);

const ALLOWED_LOGIN_ROLES = new Set(["viewer", "exporter"]);
const ALLOWED_LOGIN_STEPS = new Set([
  "credentials",
  "visit-login",
  "switch-language",
  "password-login",
  "post-login-redirect",
  "session-check",
  "session-binding",
  "open-role",
]);
const SAFE_REASON_RE = /^[a-zA-Z0-9-]{1,100}$/;
const SAFE_CHECK_LABEL_RE = /^[A-Za-z0-9:/_-]{1,160}$/;

export const PROBE_FAILURE_CODES = Object.freeze({
  NAVIGATION_TIMEOUT: "navigation-timeout",
  REQUEST_TIMEOUT: "request-timeout",
  ELEMENT_NOT_FOUND: "element-not-found",
  TEXT_MISMATCH: "text-mismatch",
  CONNECTION_FAILED: "connection-failed",
  HTTP_STATUS_MISMATCH: "http-status-mismatch",
  UNKNOWN: "native-browser-or-contract-check-failed",
});

export const CASCADING_FAILURE_REASON = "cascaded-from-prior-check-failure";

const INTERNAL_NON_CHECK_REASON_PATTERNS = [
  /^sensitive-field-detected-in-receipt$/,
  /^narrow-[a-z0-9-]+-restore-failed$/,
  /^unknown-public-route-[a-z0-9-]+$/,
  /^(?:invalid|unsupported|operation)-[a-z0-9-]+$/,
  /^(?:observed-viewer-refusal-required|viewer-refusal-persistence-override-not-allowed|api-error-envelope-unexpected-data)$/,
];

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const CALL_LOG_SPLIT_RE =
  /\r?\n(?:Call log:|=========================== logs ===========================)/;

function stripAnsi(text) {
  return typeof text === "string" ? text.replace(ANSI_ESCAPE_RE, "") : "";
}

function splitBeforeCallLog(text) {
  if (typeof text !== "string" || !text) return { head: "", callLog: "" };
  const match = CALL_LOG_SPLIT_RE.exec(text);
  if (!match) return { head: text, callLog: "" };
  return {
    head: text.slice(0, match.index),
    callLog: text.slice(match.index),
  };
}

const PREREQUISITE_CHECK_CODES = new Set([
  "detail-prerequisite",
  "second-detail-prerequisite",
]);

function extractObservedHttpStatus(error) {
  if (!error || typeof error !== "object") return null;
  return normalizeHttpStatus(error[OBSERVED_HTTP_STATUS]);
}

function readErrorTextParts(error) {
  if (!error) {
    return {
      name: "",
      code: "",
      message: "",
      causeName: "",
      causeCode: "",
      causeMessage: "",
      combined: "",
    };
  }
  const name = typeof error.name === "string" ? error.name : "";
  const code = typeof error.code === "string" ? error.code : "";
  const message =
    typeof error === "string"
      ? error
      : typeof error.message === "string"
        ? error.message
        : "";
  const cause =
    error &&
    typeof error === "object" &&
    error.cause &&
    typeof error.cause === "object"
      ? error.cause
      : null;
  const causeName = cause && typeof cause.name === "string" ? cause.name : "";
  const causeCode = cause && typeof cause.code === "string" ? cause.code : "";
  const causeMessage =
    cause && typeof cause.message === "string" ? cause.message : "";
  const combined = [name, code, message, causeName, causeCode, causeMessage]
    .filter(Boolean)
    .join("\n");
  return { name, code, message, causeName, causeCode, causeMessage, combined };
}

export function classifyProbeFailureReason(error) {
  if (error == null) return PROBE_FAILURE_CODES.UNKNOWN;

  const trustedCode = extractTrustedCheckCode(error);
  if (
    trustedCode &&
    SAFE_REASON_RE.test(trustedCode) &&
    findSensitiveReceiptLeaks(trustedCode).length === 0
  ) {
    return trustedCode;
  }

  const { name, code, message, causeName, causeCode, causeMessage } =
    readErrorTextParts(error);
  const plainName = stripAnsi(name);
  const plainCode = stripAnsi(code);
  const plainMessage = stripAnsi(message);
  const plainCauseName = stripAnsi(causeName);
  const plainCauseCode = stripAnsi(causeCode);
  const plainCauseMessage = stripAnsi(causeMessage);
  const { head: messageHead, callLog } = splitBeforeCallLog(plainMessage);
  const firstLine =
    messageHead
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? "";
  const nonExpectCombined = [
    plainName,
    plainCode,
    messageHead,
    plainCauseName,
    plainCauseCode,
    splitBeforeCallLog(plainCauseMessage).head,
  ]
    .filter(Boolean)
    .join("\n");

  if (nonExpectCombined) {
    // 1. Playwright expect(...) matchers: classify strictly from the headline
    // matcher and structured error lines before Call log:, never from page
    // content or waiting-for lines inside the call log.
    const expectMatcher = /\bexpect\([^)\n]*\)\.(not\.)?(to[A-Za-z]+)\b/.exec(
      firstLine,
    );
    if (expectMatcher) {
      const isNegated = Boolean(expectMatcher[1]);
      const matcherName = expectMatcher[2];
      const hasClosedLine =
        /^(?:Error:\s*)?(?:Target\s+(?:page,\s*context\s+or\s+browser|closed)|Browser|Page|Context)\b[^\n]*has\s+been\s+closed\b/im.test(
          messageHead,
        );
      const hasStrictModeLine = /^Error:\s*strict\s+mode\s+violation:/im.test(
        messageHead,
      );
      if (hasClosedLine || hasStrictModeLine) {
        return PROBE_FAILURE_CODES.UNKNOWN;
      }
      if (matcherName === "toBeOK") {
        return PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH;
      }
      const hasElementNotFoundLine =
        /^(?:Error:\s*element\(s\)\s+not\s+found|Received:\s*<element\(s\)\s+not\s+found>)\b/im.test(
          messageHead,
        );
      if (hasElementNotFoundLine) {
        return PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND;
      }
      if (
        /^(?:toHaveText|toContainText|toHaveAttribute|toHaveValue|toHaveTitle)$/.test(
          matcherName,
        )
      ) {
        return PROBE_FAILURE_CODES.TEXT_MISMATCH;
      }
      if (
        /^(?:toBeVisible|toBeAttached|toBeEnabled|toBeEditable|toBeInViewport)$/.test(
          matcherName,
        )
      ) {
        return isNegated
          ? PROBE_FAILURE_CODES.UNKNOWN
          : PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND;
      }
      if (matcherName === "toHaveCount") {
        return !isNegated && /^Received:\s*0\s*$/im.test(messageHead)
          ? PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND
          : PROBE_FAILURE_CODES.UNKNOWN;
      }
      return PROBE_FAILURE_CODES.UNKNOWN;
    }

    // 2. Closed targets and strict mode violations are not missing elements.
    if (
      /\bhas\s+been\s+closed\b/i.test(messageHead) ||
      /\bstrict\s+mode\s+violation:/i.test(messageHead)
    ) {
      return PROBE_FAILURE_CODES.UNKNOWN;
    }

    // 3. HTTP status mismatch (must precede connection errors for ERR_HTTP_RESPONSE_CODE_FAILURE).
    if (
      /\bnet::ERR_HTTP_RESPONSE_CODE_FAILURE\b/i.test(nonExpectCombined) ||
      /\b(?:unexpected\s+)?http(?:\s+response)?\s+status(?:\s+code)?(?:\s+mismatch|\s+error|\s*[:=]?\s*[1-5]\d{2})\b/i.test(
        nonExpectCombined,
      ) ||
      /\b(?:received|got|returned|expected)\s+(?:http\s+)?status(?:\s+code)?\s+[1-5]\d{2}\b/i.test(
        nonExpectCombined,
      ) ||
      /\bhttp\s+[45]\d{2}\b/i.test(nonExpectCombined) ||
      /\bstatus\s+code\s+[1-5]\d{2}\b/i.test(nonExpectCombined)
    ) {
      return PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH;
    }

    // 4. Connection / network failure.
    if (
      /\bnet::ERR_[A-Z0-9_]+\b/.test(nonExpectCombined) ||
      /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|ESOCKETTIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/.test(
        nonExpectCombined,
      ) ||
      /\b(?:fetch failed|socket hang up|apiRequestContext\.(?:get|post|put|patch|delete|head|fetch):\s*aborted|connection refused|connection reset|connection closed|network error|dns lookup failed|unable to connect|failed to fetch)\b/i.test(
        nonExpectCombined,
      )
    ) {
      return PROBE_FAILURE_CODES.CONNECTION_FAILED;
    }

    // 5. Navigation timeout.
    if (
      /(?:page|frame)\.(?:goto|reload|waitForURL|waitForNavigation|waitForLoadState)\b[^\n]*\b(?:timeout|timed\s+out|exceeded)\b/i.test(
        nonExpectCombined,
      ) ||
      /\b(?:timeout|timed\s+out|exceeded)\b[^\n]*\b(?:navigating\s+to|navigation|page\.(?:goto|reload|waitForURL|waitForNavigation|waitForLoadState)|waiting\s+for\s+(?:navigation|load\s+state|url))\b/i.test(
        nonExpectCombined,
      ) ||
      /\b(?:navigation|page\s+load|load\s+state)\b[^\n]*\b(?:timeout|timed\s+out|exceeded)\b/i.test(
        nonExpectCombined,
      ) ||
      /^wait-for-url-timeout$/.test(plainMessage)
    ) {
      return PROBE_FAILURE_CODES.NAVIGATION_TIMEOUT;
    }

    // 6. Request / response wait timeout.
    if (
      /\bapiRequestContext\.(?:get|post|put|patch|delete|head|fetch):\s*(?:timeout\b|[^\n]*\btimed\s+out\b)/i.test(
        nonExpectCombined,
      ) ||
      /\b(?:page|frame)\.waitForResponse\b[^\n]*\b(?:timeout|timed\s+out|exceeded)\b/i.test(
        nonExpectCombined,
      ) ||
      /\b(?:timeout|timed\s+out)\b[^\n]*\b(?:apiRequestContext\.(?:get|post|put|patch|delete|head|fetch)|(?:page|frame)\.waitForResponse|waiting\s+for\s+event\s+"response")\b/i.test(
        nonExpectCombined,
      )
    ) {
      return PROBE_FAILURE_CODES.REQUEST_TIMEOUT;
    }

    // 7. Element not found (from headline/body only; never blindly match call log waiting lines).
    if (
      /^(?:Error:\s*element\(s\)\s+not\s+found|Received:\s*<element\(s\)\s+not\s+found>)\b/im.test(
        messageHead,
      ) ||
      /\blocator\s+resolved\s+to\s+0\s+elements\b/i.test(messageHead) ||
      /^(?:heading-not-visible-or-mismatched|text-node-not-visible|element-not-visible)$/.test(
        plainMessage,
      )
    ) {
      return PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND;
    }
    if (
      /\b(?:locator|page|frame)\.(?:click|fill|focus|waitFor|textContent|innerText|getAttribute|hover|check|uncheck|selectOption|press|tap|type)\b[^\n]*\b(?:timeout|timed\s+out|exceeded)\b/i.test(
        messageHead,
      )
    ) {
      if (
        /^\s*-\s*(?:element is not (?:enabled|editable|stable)|element is outside of the viewport|(?:<[^\n]*\s+|subtree\s+)?intercepts pointer events)\s*$/im.test(
          callLog,
        )
      ) {
        return PROBE_FAILURE_CODES.UNKNOWN;
      }
      return PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND;
    }

    // 8. Non-expect text / attribute / value mismatch.
    if (
      /\bexpected\s+(?:string|substring|pattern|text|alert\s+text|lang|attr|attribute|title|heading|value)\b[^\n]*\b(?:received|to\s+equal|to\s+contain|to\s+be|got)\b/i.test(
        messageHead,
      ) ||
      /\b(?:text|content)\s+mismatch\b/i.test(messageHead)
    ) {
      return PROBE_FAILURE_CODES.TEXT_MISMATCH;
    }
  }

  if (
    SAFE_REASON_RE.test(message) &&
    findSensitiveReceiptLeaks(message).length === 0 &&
    INTERNAL_NON_CHECK_REASON_PATTERNS.some((re) => re.test(message))
  ) {
    return message;
  }

  return PROBE_FAILURE_CODES.UNKNOWN;
}

function isSafeRecordedCheckLabel(label) {
  return (
    typeof label === "string" &&
    SAFE_CHECK_LABEL_RE.test(label) &&
    findSensitiveReceiptLeaks(label).length === 0
  );
}

function resolveCascadedSourceChecks(facts, getCheck) {
  if (
    !facts ||
    typeof facts !== "object" ||
    !Array.isArray(facts.failedConditions) ||
    facts.failedConditions.length === 0 ||
    (Array.isArray(facts.unobservedConditions) &&
      facts.unobservedConditions.length > 0)
  ) {
    return { failureOrigin: "independent", cascadedFrom: [] };
  }
  const deps = new Set();
  for (const condition of facts.failedConditions) {
    if (
      !condition ||
      typeof condition !== "object" ||
      condition.reason !== "source-check-failed" ||
      !Array.isArray(condition.sourceChecks)
    ) {
      return { failureOrigin: "independent", cascadedFrom: [] };
    }
    const failedSources = condition.sourceChecks.filter(
      (source) => source?.status === "fail" && typeof source.check === "string",
    );
    if (failedSources.length === 0) {
      return { failureOrigin: "independent", cascadedFrom: [] };
    }
    for (const source of failedSources) {
      if (
        !isSafeRecordedCheckLabel(source.check) ||
        getCheck(source.check)?.status !== "fail"
      ) {
        return { failureOrigin: "independent", cascadedFrom: [] };
      }
      deps.add(source.check);
    }
  }
  if (deps.size === 0) {
    return { failureOrigin: "independent", cascadedFrom: [] };
  }
  return { failureOrigin: "cascading", cascadedFrom: [...deps] };
}

function resolveThrownPrerequisiteCascade(
  reason,
  prerequisiteChecks,
  getCheck,
) {
  if (!PREREQUISITE_CHECK_CODES.has(reason)) {
    return { failureOrigin: "independent", cascadedFrom: [] };
  }
  const failedDeps = [];
  for (const dep of Array.isArray(prerequisiteChecks)
    ? prerequisiteChecks
    : []) {
    if (
      isSafeRecordedCheckLabel(dep) &&
      getCheck(dep)?.status === "fail" &&
      !failedDeps.includes(dep)
    ) {
      failedDeps.push(dep);
    }
  }
  if (failedDeps.length === 0) {
    return { failureOrigin: "independent", cascadedFrom: [] };
  }
  return { failureOrigin: "cascading", cascadedFrom: failedDeps };
}

export function normalizeHttpStatus(status) {
  return typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
    ? status
    : null;
}

function readResponseHttpStatus(response) {
  if (!response || typeof response.status !== "function") return null;
  try {
    return normalizeHttpStatus(response.status());
  } catch {
    return null;
  }
}

function extractTrustedCheckCode(error) {
  if (!error || typeof error !== "object") return null;
  const code = error[TRUSTED_CHECK_CODE];
  return typeof code === "string" ? code : null;
}

function resolveTrustedStepCheckCode(step, httpStatus, checkCode) {
  if (step === "visit-login") {
    if (httpStatus === 200) {
      return VISIT_LOGIN_200_CHECK_CODES.has(checkCode) ? checkCode : null;
    }
    return checkCode === LOGIN_CHECK_CODES.UI_HTTP_200_REQUIRED
      ? checkCode
      : null;
  }
  if (step === "switch-language") {
    return httpStatus === null &&
      checkCode === LOGIN_CHECK_CODES.LANGUAGE_SWITCH_NOT_HANDLED
      ? checkCode
      : null;
  }
  if (step === "session-check") {
    return httpStatus === 200 && SESSION_CHECK_200_CHECK_CODES.has(checkCode)
      ? checkCode
      : null;
  }
  if (step === "session-binding") {
    return httpStatus === 200 && SESSION_BINDING_200_CHECK_CODES.has(checkCode)
      ? checkCode
      : null;
  }
  return null;
}

function freezeLoginFailureReceipt(receipt, trustedCheckCode = null) {
  if (trustedCheckCode) {
    Object.defineProperty(receipt, TRUSTED_CHECK_CODE, {
      value: trustedCheckCode,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(receipt);
}

export function classifyNormalPasswordLoginStatus(status) {
  const httpStatus = normalizeHttpStatus(status);
  if (httpStatus === 200) {
    return {
      ok: true,
      httpStatus: 200,
      hasHttpResponse: true,
      failureClass: null,
      reason: null,
    };
  }
  if (httpStatus === null) {
    return {
      ok: false,
      httpStatus: null,
      hasHttpResponse: false,
      failureClass: LOGIN_FAILURE_CLASSES.NO_HTTP_RESPONSE,
      reason: "normal-password-login-no-http-response",
    };
  }
  let failureClass;
  if (httpStatus === 401) {
    failureClass = LOGIN_FAILURE_CLASSES.HTTP_401;
  } else if (httpStatus === 403) {
    failureClass = LOGIN_FAILURE_CLASSES.HTTP_403;
  } else if (httpStatus === 429) {
    failureClass = LOGIN_FAILURE_CLASSES.HTTP_429;
  } else if (httpStatus >= 500 && httpStatus <= 599) {
    failureClass = LOGIN_FAILURE_CLASSES.HTTP_5XX;
  } else if (httpStatus >= 400 && httpStatus <= 499) {
    failureClass = LOGIN_FAILURE_CLASSES.HTTP_4XX;
  } else if (httpStatus >= 300 && httpStatus <= 399) {
    failureClass = LOGIN_FAILURE_CLASSES.HTTP_3XX;
  } else {
    failureClass = LOGIN_FAILURE_CLASSES.HTTP_NON_200;
  }
  return {
    ok: false,
    httpStatus,
    hasHttpResponse: true,
    failureClass,
    reason: `normal-password-login-http-${httpStatus}`,
  };
}

export function classifyNormalPasswordLoginResponse(response) {
  return classifyNormalPasswordLoginStatus(readResponseHttpStatus(response));
}

export function buildDeidentifiedLoginFailureReceipt(input = {}) {
  const safeInput = input && typeof input === "object" ? input : {};
  const {
    role,
    step,
    httpStatus = null,
    failureClass = LOGIN_FAILURE_CLASSES.LOGIN_STEP_FAILED,
    checkCode = null,
  } = safeInput;
  const rawCheckCode =
    typeof safeInput[TRUSTED_CHECK_CODE] === "string"
      ? safeInput[TRUSTED_CHECK_CODE]
      : checkCode;
  const safeRole = ALLOWED_LOGIN_ROLES.has(role) ? role : "unknown";
  const safeStep = ALLOWED_LOGIN_STEPS.has(step) ? step : "open-role";
  const rawHttpStatus = normalizeHttpStatus(httpStatus);

  if (safeStep === "credentials") {
    return freezeLoginFailureReceipt({
      role: safeRole,
      step: "credentials",
      httpStatus: null,
      hasHttpResponse: false,
      failureClass: LOGIN_FAILURE_CLASSES.CREDENTIALS_MISSING,
      reason: "existing-role-credentials-missing",
    });
  }

  if (safeStep === "password-login") {
    if (rawHttpStatus !== null && rawHttpStatus !== 200) {
      const classified = classifyNormalPasswordLoginStatus(rawHttpStatus);
      return freezeLoginFailureReceipt({
        role: safeRole,
        step: "password-login",
        httpStatus: classified.httpStatus,
        hasHttpResponse: true,
        failureClass: classified.failureClass,
        reason: classified.reason,
      });
    }
    if (
      rawHttpStatus === null &&
      failureClass === LOGIN_FAILURE_CLASSES.NO_HTTP_RESPONSE
    ) {
      return freezeLoginFailureReceipt({
        role: safeRole,
        step: "password-login",
        httpStatus: null,
        hasHttpResponse: false,
        failureClass: LOGIN_FAILURE_CLASSES.NO_HTTP_RESPONSE,
        reason: "normal-password-login-no-http-response",
      });
    }
    return freezeLoginFailureReceipt({
      role: safeRole,
      step: "password-login",
      httpStatus: rawHttpStatus,
      hasHttpResponse: rawHttpStatus !== null,
      failureClass: LOGIN_FAILURE_CLASSES.LOGIN_STEP_FAILED,
      reason: "native-browser-or-contract-check-failed",
    });
  }

  if (
    safeStep === "visit-login" &&
    rawHttpStatus !== null &&
    rawHttpStatus !== 200
  ) {
    return freezeLoginFailureReceipt(
      {
        role: safeRole,
        step: "visit-login",
        httpStatus: rawHttpStatus,
        hasHttpResponse: true,
        failureClass: LOGIN_FAILURE_CLASSES.LOGIN_STEP_FAILED,
        reason: LOGIN_CHECK_CODES.UI_HTTP_200_REQUIRED,
      },
      LOGIN_CHECK_CODES.UI_HTTP_200_REQUIRED,
    );
  }

  if (
    safeStep === "session-check" &&
    rawHttpStatus !== null &&
    rawHttpStatus !== 200
  ) {
    return freezeLoginFailureReceipt({
      role: safeRole,
      step: "session-check",
      httpStatus: rawHttpStatus,
      hasHttpResponse: true,
      failureClass: LOGIN_FAILURE_CLASSES.LOGIN_STEP_FAILED,
      reason: `http-${rawHttpStatus}-expected-200`,
    });
  }

  const trustedCheckCode = resolveTrustedStepCheckCode(
    safeStep,
    rawHttpStatus,
    rawCheckCode,
  );
  return freezeLoginFailureReceipt(
    {
      role: safeRole,
      step: safeStep,
      httpStatus: rawHttpStatus,
      hasHttpResponse: rawHttpStatus !== null,
      failureClass: LOGIN_FAILURE_CLASSES.LOGIN_STEP_FAILED,
      reason: trustedCheckCode ?? "native-browser-or-contract-check-failed",
    },
    trustedCheckCode,
  );
}

function createRoleLoginFailureError(details) {
  const receipt = buildDeidentifiedLoginFailureReceipt(details);
  const error = new Error(receipt.reason);
  error.loginFailureReceipt = receipt;
  return error;
}

export function extractSafeLoginFailureReceipt(error) {
  if (
    !error ||
    typeof error !== "object" ||
    !error.loginFailureReceipt ||
    typeof error.loginFailureReceipt !== "object"
  ) {
    return null;
  }
  return buildDeidentifiedLoginFailureReceipt(error.loginFailureReceipt);
}

export async function openRole(browser, role, cfg) {
  const safeRole = ALLOWED_LOGIN_ROLES.has(role) ? role : "unknown";
  const baseEmail = process.env.OPS_DEV_TEST_INVITEE_EMAIL?.trim();
  const password =
    process.env[
      role === "viewer"
        ? "OPS_DEV_AGENCY_VIEWER_PASSWORD"
        : "OPS_DEV_AGENCY_EXPORTER_PASSWORD"
    ];
  if (!(baseEmail && password)) {
    throw createRoleLoginFailureError({
      role: safeRole,
      step: "credentials",
      httpStatus: null,
      failureClass: LOGIN_FAILURE_CLASSES.CREDENTIALS_MISSING,
    });
  }
  const email =
    role === "exporter" ? baseEmail.replace("@", "+exporter@") : baseEmail;
  let context = null;
  let step = "open-role";
  let stepHttpStatus = null;
  try {
    context = await openContext(browser, cfg);
    step = "visit-login";
    stepHttpStatus = null;
    const page = await context.newPage();
    await visit(page, "/login", cfg, {
      onResponse: (response) => {
        stepHttpStatus = readResponseHttpStatus(response);
      },
    });
    if ((await page.locator("html").getAttribute("lang")) !== "en") {
      step = "switch-language";
      stepHttpStatus = null;
      await switchLanguage(page, "切換語言至 English", "en");
      await page
        .getByRole("heading", {
          name: "Regulatory Agency Read-Only Portal",
          exact: true,
        })
        .waitFor();
    }
    step = "password-login";
    stepHttpStatus = null;
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').fill(password);
    let observedLoginStatus = null;
    const recordObservedLoginResponse = (res) => {
      const status = readResponseHttpStatus(res);
      if (status !== null) {
        observedLoginStatus = status;
        stepHttpStatus = status;
      }
    };
    const responsePromise = page.waitForResponse((res) => {
      try {
        const matched =
          new URL(res.url()).pathname === "/api/auth/agency/password-login" &&
          res.request().method() === "POST";
        if (matched) {
          recordObservedLoginResponse(res);
        }
        return matched;
      } catch {
        return false;
      }
    });
    responsePromise.then(recordObservedLoginResponse).catch(() => {});
    let submitError = null;
    try {
      await Promise.all([
        responsePromise,
        page.locator('button[type="submit"]').click(),
      ]);
    } catch (error) {
      submitError = error;
    }
    const loginOutcome = classifyNormalPasswordLoginStatus(observedLoginStatus);
    if (!loginOutcome.ok) {
      throw createRoleLoginFailureError({
        role: safeRole,
        step: "password-login",
        httpStatus: loginOutcome.httpStatus,
        failureClass: loginOutcome.failureClass,
      });
    }
    if (submitError) {
      throw createRoleLoginFailureError({
        role: safeRole,
        step: "password-login",
        httpStatus: loginOutcome.httpStatus,
        failureClass: LOGIN_FAILURE_CLASSES.LOGIN_STEP_FAILED,
      });
    }
    stepHttpStatus = 200;
    step = "post-login-redirect";
    await page.waitForURL(`${cfg.origin}/`);
    step = "session-check";
    stepHttpStatus = null;
    const sessionResponse = await context.request.get(
      `${cfg.origin}/api/auth/session`,
      {
        headers: cloudHeaders(),
      },
    );
    stepHttpStatus = readResponseHttpStatus(sessionResponse);
    const session = await body(sessionResponse);
    step = "session-binding";
    check(
      session.active === true &&
        session.identity?.realm === "agency" &&
        session.identity?.actor_type === "agency_user" &&
        session.identity?.agency_id === cfg.fixture.agencyId,
      "role-session-agency-binding",
    );
    check(
      session.identity.roles?.includes(`agency_${role}`) &&
        (role !== "viewer" ||
          !session.identity.roles.includes("agency_exporter")),
      "role-session-permissions",
    );
    let roleBinding;
    try {
      roleBinding = extractDeidentifiedRoleBinding(role, session.identity);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === LOGIN_CHECK_CODES.SENSITIVE_FIELD_DETECTED_IN_RECEIPT
      ) {
        check(false, LOGIN_CHECK_CODES.SENSITIVE_FIELD_DETECTED_IN_RECEIPT);
      }
      throw error;
    }
    return {
      context,
      page,
      roleBinding,
      httpStatus: 200,
    };
  } catch (error) {
    const existingReceipt = extractSafeLoginFailureReceipt(error);
    const trustedCheckCode = extractTrustedCheckCode(error);
    const failureError = createRoleLoginFailureError(
      existingReceipt ?? {
        role: safeRole,
        step,
        httpStatus: stepHttpStatus,
        failureClass: LOGIN_FAILURE_CLASSES.LOGIN_STEP_FAILED,
        checkCode: trustedCheckCode,
      },
    );
    if (context && typeof context.close === "function") {
      try {
        await context.close();
      } catch {
        // Preserve the original login failure receipt when context cleanup fails.
      }
    }
    throw failureError;
  }
}

export async function recordNormalRoleLogin({
  browser,
  role,
  cfg,
  record,
  label,
  roleBindings,
}) {
  const safeRole = ALLOWED_LOGIN_ROLES.has(role) ? role : "unknown";
  let opened = null;
  await record(label, async () => {
    opened = await openRole(browser, role, cfg);
    if (opened.roleBinding && roleBindings) {
      roleBindings[role] = opened.roleBinding;
    }
    return {
      role: safeRole,
      step: "password-login",
      httpStatus: normalizeHttpStatus(opened.httpStatus) ?? 200,
      hasHttpResponse: true,
      sessionBound: true,
    };
  });
  return opened;
}

export const cloudHeaders = () =>
  process.env.AGENCY_ID_TOKEN
    ? { "X-Serverless-Authorization": `Bearer ${process.env.AGENCY_ID_TOKEN}` }
    : {};

export async function api(page, path) {
  return body(
    await page.request.get(`${new URL(page.url()).origin}/api/agency/${path}`, {
      headers: cloudHeaders(),
    }),
  );
}

export function assertRecord(row, fixture) {
  check(
    Boolean(row) && typeof row === "object" && !Array.isArray(row),
    "record-object-required",
  );
  check(
    findSensitiveReceiptLeaks(row).length === 0,
    "sensitive-field-detected-in-receipt",
  );
  for (const [wire, key] of [
    ["record_id", "recordId"],
    ["order_id", "orderId"],
    ["trip_id", "tripId"],
  ])
    check(row[wire] === fixture[key], `same-${key}-required`);
  check(
    row.toll_minor === null ||
      (typeof row.toll_minor === "number" &&
        Number.isSafeInteger(row.toll_minor) &&
        row.toll_minor >= 0),
    "record-toll-minor-invalid",
  );
  check(
    row.collected_fare_minor === null ||
      (typeof row.collected_fare_minor === "number" &&
        Number.isSafeInteger(row.collected_fare_minor) &&
        row.collected_fare_minor >= 0),
    "record-collected-fare-minor-invalid",
  );
  check(
    row.pickup_at === null || parseStrictIsoTimestampMs(row.pickup_at) !== null,
    "record-pickup-at-invalid",
  );
  check(
    row.dropoff_at === null ||
      parseStrictIsoTimestampMs(row.dropoff_at) !== null,
    "record-dropoff-at-invalid",
  );
  check(
    Boolean(row.route) &&
      typeof row.route === "object" &&
      !Array.isArray(row.route) &&
      typeof row.route.source === "string" &&
      typeof row.payment_status === "string" &&
      parseStrictIsoTimestampMs(row.retain_until) !== null,
    "record-provenance-payment-retention-required",
  );
  check(
    parseStrictIsoTimestampMs(row.reserved_at) !== null,
    "record-reserved-at-invalid",
  );
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(row.reserved_at));
  check(
    ["year", "month", "day"]
      .map((key) => parts.find((part) => part.type === key).value)
      .join("-") === fixture.serviceDate,
    "fixture-taipei-service-date",
  );
}

export async function readDetail(page, cfg) {
  await visit(page, "/trip-records", cfg);
  await page.locator('input[name="recordId"]').fill(cfg.fixture.recordId);
  await Promise.all([
    page.waitForURL(
      (url) => url.searchParams.get("recordId") === cfg.fixture.recordId,
    ),
    page.locator('button[type="submit"]').click(),
  ]);
  const query = new URLSearchParams({
    recordId: cfg.fixture.recordId,
    orderId: cfg.fixture.orderId,
    tripId: cfg.fixture.tripId,
  });
  const rows = await api(page, `trip-records?${query}`);
  check(rows.total === 1 && rows.items.length === 1, "exact-same-record-list");
  assertRecord(rows.items[0], cfg.fixture);
  const { expect } = await import("@playwright/test");
  await expect(page.locator("main tbody tr")).toHaveCount(1);
  const path = `/trip-records/${encodeURIComponent(cfg.fixture.recordId)}`;
  await page.locator(`main a[href="${path}"]`).click();
  await page.waitForURL(`${cfg.origin}${path}`);
  const row = await api(
    page,
    `trip-records/${encodeURIComponent(cfg.fixture.recordId)}`,
  );
  assertRecord(row, cfg.fixture);
  await assertEnglishDetail(page, row);
  const response = await page.reload({ waitUntil: "domcontentloaded" });
  check(
    response.status() === 200 &&
      response.headers()["x-drts-candidate-sha"] === cfg.runtimeSha,
    "detail-refresh-sha",
  );
  await assertEnglishDetail(page, row);
  return row;
}

export const detailCell = (page, label) =>
  page
    .locator("main dt")
    .filter({
      hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    })
    .locator("xpath=following-sibling::dd[1]");
export async function assertEnglishDetail(page, row) {
  const { expect } = await import("@playwright/test");
  await expect(detailCell(page, "Record ID")).toHaveText(row.record_id);
  await expect(detailCell(page, "Order ID / Trip ID")).toHaveText(
    `${row.order_id} / ${row.trip_id}`,
  );
  const sources = {
    driver_gps: "Driver GPS trajectory",
    mixed: "Mixed trajectory (partial GPS samples + pickup/dropoff summary)",
    pickup_dropoff_summary: "Pickup/dropoff & distance summary",
    provider_route: "Dispatch estimated route",
    unavailable: "Not provided",
  };
  const payments = {
    captured: "Captured (collected)",
    refunded: "Refunded (collected 0)",
    authorized: "Authorized (pending capture)",
    not_selected: "Payment not selected",
    failed: "Charge failed",
    manual_recovery: "Pending manual recovery",
    unknown: "Payment status not provided",
  };
  check(
    sources[row.route.source] && payments[row.payment_status],
    "known-record-semantics",
  );
  await expect(detailCell(page, "Route Source (Provenance)")).toHaveText(
    sources[row.route.source],
  );
  const amount =
    row.collected_fare_minor === null
      ? "Not provided"
      : `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(row.collected_fare_minor / 100)} ${row.currency}`.trim();
  await expect(detailCell(page, "Collected Fare")).toHaveText(
    `${amount} (${payments[row.payment_status]})`,
  );
  await expect(detailCell(page, "Generated At / Retained Until")).toContainText(
    taipeiTime(row.retain_until, "en"),
  );
  await expect(pageAlerts(page)).toHaveCount(0);
}

export const taipeiTime = (value, locale) =>
  new Intl.DateTimeFormat(locale === "zh" ? "zh-TW" : "en-US", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(value));

// RFC4180, including embedded commas/newlines and escaped quotes.
export function csvRows(text) {
  const rows = [];
  let row = [],
    cell = "",
    quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (char === "," && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((char === "\r" || char === "\n") && !quoted) {
      if (char === "\r" && text[i + 1] === "\n") i++;
      rows.push([...row, cell]);
      row = [];
      cell = "";
    } else cell += char;
  }
  check(!quoted, "unbalanced-csv");
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

export function assertCsv(bytes, manifestHash, row) {
  check(
    /^[a-f0-9]{64}$/.test(manifestHash) && sha256(bytes) === manifestHash,
    "csv-bytes-manifest-mismatch",
  );
  const rows = csvRows(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  check(
    rows.length === 2 &&
      rows[0].length === rows[1].length &&
      new Set(rows[0]).size === rows[0].length,
    "csv-exactly-one-record",
  );
  const expected = {
    recordId: row.record_id,
    orderId: row.order_id,
    tripId: row.trip_id,
    routeSource: row.route.source,
    collectedFareMinor: row.collected_fare_minor,
    paymentStatus: row.payment_status,
    tollMinor: row.toll_minor,
    retainUntil: row.retain_until,
  };
  for (const [key, value] of Object.entries(expected)) {
    check(rows[0].includes(key), "csv-required-column");
    check(
      rows[1][rows[0].indexOf(key)] === (value == null ? "" : String(value)),
      `csv-${key}-readback`,
    );
  }
  return {
    csvBytes: bytes.length,
    csvSha256: sha256(bytes),
    manifestHash,
    csvRows: 1,
    verifiedColumns: Object.keys(expected),
  };
}

function assertExactExportScope(
  actualScope,
  expectedScope,
  requiredCode,
  mismatchCode,
) {
  check(
    Boolean(actualScope) &&
      typeof actualScope === "object" &&
      !Array.isArray(actualScope),
    requiredCode,
  );
  const scopeMap = {
    recordId: ["record_id", "recordId"],
    orderId: ["order_id", "orderId"],
    tripId: ["trip_id", "tripId"],
  };
  const allowedScopeWireKeys = new Set(Object.values(scopeMap).flat());
  for (const [k, v] of Object.entries(actualScope)) {
    if (v !== undefined) {
      check(allowedScopeWireKeys.has(k), mismatchCode);
    }
  }
  const normalized = {};
  for (const [scopeKey, wireKeys] of Object.entries(scopeMap)) {
    const present = wireKeys.filter((wk) => actualScope[wk] !== undefined);
    check(present.length > 0, mismatchCode);
    for (const wk of present) {
      check(actualScope[wk] === expectedScope[scopeKey], mismatchCode);
    }
    normalized[scopeKey] = actualScope[present[0]];
  }
  return normalized;
}

export async function exportRecord(
  page,
  role,
  cfg,
  row,
  expectImpl,
  roleBinding = null,
) {
  const expect = expectImpl ?? (await import("@playwright/test")).expect;
  const forwardedToApi = cfg?.apiRequestIdForwarded === true;
  const scope = {
    recordId: cfg.fixture.recordId,
    orderId: cfg.fixture.orderId,
    tripId: cfg.fixture.tripId,
  };
  const EXPORT_POLL_CLOCK_SKEW_MS = 5_000;
  await visit(page, `/trip-records/exports?${new URLSearchParams(scope)}`, cfg);
  const previewStartedMs = Date.now();
  const preview = await clickResponse(
    page,
    "trip-records/export-jobs/preview",
    "POST",
    () =>
      page
        .getByRole("button", { name: "Preview Record Count", exact: true })
        .click(),
  );
  if (role === "viewer") {
    const previewRes = await readApiResponse(preview, 403, { forwardedToApi });
    await expect(pageAlerts(page)).toHaveText(
      "This account lacks export permission (agency_exporter), or the requested data does not belong to this agency.",
    );
    await page
      .getByLabel("Export Purpose (Required)", { exact: true })
      .fill("Controlled synthetic same-trip acceptance: viewer refusal");
    const denied = await clickResponse(
      page,
      "trip-records/export-jobs",
      "POST",
      () =>
        page
          .getByRole("button", { name: "Create Export Job", exact: true })
          .click(),
    );
    const createRes = await readApiResponse(denied, 403, { forwardedToApi });
    await expect(page.locator("main code")).toHaveCount(0);
    return buildViewerExportRefusalReceipt({
      agencyId: cfg.fixture.agencyId,
      scope,
      preview: { ...previewRes, forbiddenAlertVerified: true },
      create: { ...createRes, uiJobIdDisplayed: false },
    });
  }
  let expectedActorId =
    roleBinding?.principalId ??
    cfg?.roleBinding?.principalId ??
    cfg?.roleBindings?.[role]?.principalId ??
    null;
  if (!expectedActorId && typeof page?.context === "function") {
    const ctxReq = page.context()?.request;
    if (typeof ctxReq?.get === "function") {
      const session = await body(
        await ctxReq.get(`${cfg.origin}/api/auth/session`, {
          headers: cloudHeaders(),
        }),
      );
      expectedActorId =
        session?.identity?.principal_id ??
        session?.identity?.principalId ??
        session?.identity?.actor_id ??
        session?.identity?.actorId ??
        null;
    }
  }
  check(
    typeof expectedActorId === "string" && expectedActorId.trim().length > 0,
    "exporter-role-binding-required",
  );
  const previewRes = await readApiResponse(preview, 201, { forwardedToApi });
  const previewData = previewRes.data;
  check(
    Boolean(previewData) &&
      typeof previewData === "object" &&
      !Array.isArray(previewData),
    "export-preview-view-required",
  );
  check(previewData.record_count === 1, "export-preview-one-record");
  const verifiedPreviewScope = assertExactExportScope(
    previewData.scope,
    scope,
    "export-preview-scope-required",
    "export-preview-scope-mismatch",
  );
  check(previewData.format === "csv", "export-preview-format-invalid");
  check(
    previewData.purpose_required === true,
    "export-preview-purpose-required-invalid",
  );
  const previewedAtMs = parseStrictIsoTimestampMs(previewData.previewed_at);
  check(previewedAtMs !== null, "export-preview-timestamp-invalid");
  const previewObservedMs = parseStrictIsoTimestampMs(previewRes.observedAt);
  check(
    previewObservedMs !== null &&
      previewedAtMs >= previewStartedMs - EXPORT_POLL_CLOCK_SKEW_MS,
    "export-preview-timestamp-before-request",
  );
  check(
    previewedAtMs <= previewObservedMs + EXPORT_POLL_CLOCK_SKEW_MS,
    "export-preview-timestamp-after-observed-at",
  );
  await page
    .getByLabel("Export Purpose (Required)", { exact: true })
    .fill(
      "Authorized shared-dev synthetic same-trip R11 acceptance; no customer data changes.",
    );
  const createStartedMs = Date.now();
  const createRes = await readApiResponse(
    await clickResponse(page, "trip-records/export-jobs", "POST", () =>
      page
        .getByRole("button", { name: "Create Export Job", exact: true })
        .click(),
    ),
    201,
    { forwardedToApi },
  );
  const createObservedMs = parseStrictIsoTimestampMs(createRes.observedAt);
  const created = createRes.data;
  check(
    Boolean(created) && typeof created === "object" && !Array.isArray(created),
    "export-create-view-required",
  );
  check(
    typeof created.job_id === "string" &&
      /^[A-Za-z0-9_-]+$/.test(created.job_id),
    "export-job-id",
  );
  check(
    ["pending", "running", "completed", "failed"].includes(created.status),
    "export-create-status-invalid",
  );
  check(created.status !== "failed", "export-job-failed");
  check(
    typeof created.idempotent_replay === "boolean",
    "export-create-idempotent-replay-invalid",
  );
  if (!created.idempotent_replay) {
    check(
      created.status === "pending",
      "export-create-status-expected-pending",
    );
  }
  const EXPORT_JOB_STATUS_RANK = {
    pending: 0,
    running: 1,
    completed: 2,
  };
  let lastObservedStatusRank = EXPORT_JOB_STATUS_RANK[created.status];
  const path = `trip-records/export-jobs/${created.job_id}`;
  const statusResponses = [];
  await expect
    .poll(
      async () => {
        const statusRes = await readApiResponse(
          await clickResponse(page, path, "GET", () =>
            page
              .getByRole("button", { name: "Refresh Status", exact: true })
              .click(),
          ),
          200,
          { forwardedToApi },
        );
        const job = statusRes.data;
        check(
          Boolean(job) && typeof job === "object" && !Array.isArray(job),
          "export-job-view-required",
        );
        check(job.job_id === created.job_id, "export-job-id-mismatch");
        check(
          job.agency_id === cfg.fixture.agencyId && job.record_count === 1,
          "export-job-owner-and-count",
        );
        check(
          typeof job.requested_by_actor_id === "string" &&
            job.requested_by_actor_id === expectedActorId,
          "export-job-actor-mismatch",
        );
        assertExactExportScope(
          job.scope,
          scope,
          "export-job-scope-required",
          "export-job-scope-mismatch",
        );
        check(
          ["pending", "running", "completed", "failed"].includes(job.status),
          "export-job-status-invalid",
        );
        check(job.status !== "failed", "export-job-failed");
        const currentStatusRank = EXPORT_JOB_STATUS_RANK[job.status];
        check(
          currentStatusRank >= lastObservedStatusRank,
          "export-job-status-regressed",
        );
        lastObservedStatusRank = currentStatusRank;
        check(
          typeof job.download_available === "boolean",
          "export-job-download-available-required",
        );
        if (job.status !== "completed") {
          check(
            job.download_available === false,
            "export-job-download-available-before-completed",
          );
        } else {
          check(
            job.download_available === true,
            "export-job-download-available-expected-true",
          );
        }
        const createdAtMs = parseStrictIsoTimestampMs(job.created_at);
        check(createdAtMs !== null, "export-job-created-at-invalid");
        const updatedAtMs = parseStrictIsoTimestampMs(job.updated_at);
        check(updatedAtMs !== null, "export-job-updated-at-invalid");
        check(
          updatedAtMs >= createdAtMs,
          "export-job-updated-at-before-created-at",
        );
        const statusObservedMs = parseStrictIsoTimestampMs(
          statusRes.observedAt,
        );
        check(
          statusObservedMs !== null &&
            createdAtMs <= statusObservedMs + EXPORT_POLL_CLOCK_SKEW_MS,
          "export-job-created-at-after-observed-at",
        );
        check(
          createObservedMs !== null &&
            createdAtMs <= createObservedMs + EXPORT_POLL_CLOCK_SKEW_MS,
          "export-job-created-at-after-create-observed-at",
        );
        check(
          updatedAtMs <= statusObservedMs + EXPORT_POLL_CLOCK_SKEW_MS,
          "export-job-updated-at-after-observed-at",
        );
        if (!created.idempotent_replay) {
          check(
            createdAtMs >= createStartedMs - EXPORT_POLL_CLOCK_SKEW_MS,
            "export-job-created-at-before-create-request",
          );
        }
        if (statusResponses.length > 0) {
          const firstPoll = statusResponses[0];
          const prevPoll = statusResponses[statusResponses.length - 1];
          check(
            createdAtMs === firstPoll.createdAtMs,
            "export-job-created-at-changed-across-polls",
          );
          check(
            updatedAtMs >= prevPoll.updatedAtMs,
            "export-job-updated-at-regressed-across-polls",
          );
        }
        statusResponses.push({
          statusRes,
          jobId: job.job_id,
          createdAtMs,
          updatedAtMs,
        });
        return job.status;
      },
      { timeout: 60000 },
    )
    .toBe("completed");
  check(statusResponses.length > 0, "export-job-status-poll-required");
  const downloadRes = await readApiResponse(
    await clickResponse(page, `${path}/download`, "GET", () =>
      page
        .getByRole("button", { name: "Get Download Link", exact: true })
        .click(),
    ),
    200,
    { forwardedToApi },
  );
  const lastPoll = statusResponses[statusResponses.length - 1];
  const downloadObservedMs = parseStrictIsoTimestampMs(downloadRes.observedAt);
  check(
    downloadObservedMs !== null &&
      lastPoll.createdAtMs <= downloadObservedMs + EXPORT_POLL_CLOCK_SKEW_MS,
    "export-job-created-at-after-download",
  );
  check(
    lastPoll.updatedAtMs <= downloadObservedMs + EXPORT_POLL_CLOCK_SKEW_MS,
    "export-job-updated-at-after-download",
  );
  const metadata = downloadRes.data;
  check(
    Boolean(metadata) &&
      typeof metadata === "object" &&
      !Array.isArray(metadata),
    "download-metadata-required",
  );
  check(
    metadata.record_count === 1 && metadata.job_id === created.job_id,
    "download-same-job",
  );
  check(
    Boolean(metadata.download) &&
      typeof metadata.download === "object" &&
      !Array.isArray(metadata.download),
    "download-controlled-metadata-required",
  );
  check(
    typeof metadata.manifest_hash === "string" &&
      /^[a-f0-9]{64}$/.test(metadata.manifest_hash),
    "download-manifest-hash-invalid",
  );
  check(
    typeof metadata.download.manifest_hash === "string" &&
      /^[a-f0-9]{64}$/.test(metadata.download.manifest_hash),
    "download-inner-manifest-hash-invalid",
  );
  check(
    metadata.download.manifest_hash === metadata.manifest_hash,
    "download-manifest-hash-mismatch",
  );
  check(
    typeof metadata.download.download_url === "string" &&
      metadata.download.download_url.length > 0,
    "download-url-required",
  );
  const link = page.getByRole("link", {
    name: "Download (while signed link is valid)",
    exact: true,
  });
  await expect(link).toHaveAttribute("href", metadata.download.download_url);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    link.click(),
  ]);
  check((await download.failure()) === null, "csv-download-failed");
  const stream = await download.createReadStream();
  check(stream, "download-stream-required");
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const csvFacts = assertCsv(
    Buffer.concat(chunks),
    metadata.manifest_hash,
    row,
  );
  const statusOperations = statusResponses.map((entry, idx) => ({
    operationKey:
      statusResponses.length === 1
        ? "exporter:export_status"
        : `exporter:export_status:${idx + 1}`,
    ...(statusResponses.length > 1 ? { pollIndex: idx + 1 } : {}),
    role: "exporter",
    agencyId: cfg.fixture.agencyId,
    action: "export_status",
    resourceType: "trip_record_export",
    expectedOutcome: "success",
    expectedResourceId: entry.jobId,
    expectedFilter: {},
    expectedRowCount: 0,
    expectedTotalCount: 1,
    expectedManifestHash: null,
    httpStatus: 200,
    requestId: entry.statusRes.requestIdInfo.requestId,
    requestIdProvenance: entry.statusRes.requestIdInfo.provenance,
    observedAt: entry.statusRes.observedAt,
  }));
  return buildExporterExportReceipt({
    agencyId: cfg.fixture.agencyId,
    jobId: created.job_id,
    recordCount: 1,
    scope,
    createStatus: created.status,
    idempotentReplay: created.idempotent_replay,
    csvFacts,
    operations: [
      {
        operationKey: "exporter:export_preview",
        role: "exporter",
        agencyId: cfg.fixture.agencyId,
        action: "export_preview",
        resourceType: "trip_record_export",
        expectedOutcome: "success",
        expectedResourceId: null,
        expectedFilter: verifiedPreviewScope,
        expectedRowCount: 0,
        expectedTotalCount: 1,
        expectedManifestHash: null,
        httpStatus: 201,
        requestId: previewRes.requestIdInfo.requestId,
        requestIdProvenance: previewRes.requestIdInfo.provenance,
        observedAt: previewRes.observedAt,
      },
      {
        operationKey: "exporter:export_create",
        role: "exporter",
        agencyId: cfg.fixture.agencyId,
        action: "export_create",
        resourceType: "trip_record_export",
        expectedOutcome: "success",
        expectedResourceId: created.job_id,
        expectedFilter: scope,
        idempotentReplay: created.idempotent_replay,
        expectedRowCount: 0,
        expectedTotalCount: 1,
        expectedManifestHash: null,
        httpStatus: 201,
        requestId: createRes.requestIdInfo.requestId,
        requestIdProvenance: createRes.requestIdInfo.provenance,
        observedAt: createRes.observedAt,
      },
      ...statusOperations,
      {
        operationKey: "exporter:export_download",
        role: "exporter",
        agencyId: cfg.fixture.agencyId,
        action: "export_download",
        resourceType: "trip_record_export",
        expectedOutcome: "success",
        expectedResourceId: created.job_id,
        expectedFilter: {},
        expectedRowCount: 1,
        expectedTotalCount: 1,
        expectedManifestHash: metadata.manifest_hash,
        httpStatus: 200,
        requestId: downloadRes.requestIdInfo.requestId,
        requestIdProvenance: downloadRes.requestIdInfo.provenance,
        observedAt: downloadRes.observedAt,
      },
    ],
  });
}

export const NON_OWNED_EXPORT_CHECKS = Object.freeze([
  {
    label: "exporter:R11-non-owned-export-status-refusal",
    action: "export_status",
  },
  {
    label: "exporter:R11-non-owned-export-download-refusal",
    action: "export_download",
  },
]);

// One GET for an export job this exporter did not create. The API returns
// MULTI_TAXI_EXPORT_JOB_NOT_FOUND alike for another agency's, a colleague's or a
// platform job (and any other report type), and REPORT_JOB_NOT_FOUND when no
// such job exists. A pass therefore proves only that a non-owned job was
// refused; that it belongs to the declared agency needs a separate
// platform-side readback.
export async function probeNonOwnedExportRefusal(page, cfg, action) {
  const foreign = cfg.foreignExportJob;
  if (!foreign)
    return { status: "pending", reason: "foreign-export-job-not-provided" };
  const path = `/api/agency/trip-records/export-jobs/${encodeURIComponent(foreign.jobId)}`;
  const refusal = await readApiResponse(
    // No redirect: that would be a second request carrying the WIF header.
    await page.request.get(
      `${cfg.origin}${path}${action === "export_download" ? "/download" : ""}`,
      { headers: cloudHeaders(), maxRedirects: 0 },
    ),
    404,
    { forwardedToApi: cfg.apiRequestIdForwarded === true },
  );
  check(
    refusal.errorEnvelopeFormat === "api-error-object",
    "non-owned-export-api-error-code-required",
  );
  check(
    refusal.errorCode !== "REPORT_JOB_NOT_FOUND",
    "non-owned-export-job-does-not-exist",
  );
  check(
    refusal.errorCode === "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
    "non-owned-export-error-code-mismatch",
  );
  return {
    claim: "non-owned-export-job-refused",
    jobId: foreign.jobId,
    httpStatus: refusal.status,
    errorCode: refusal.errorCode,
    foreignAgencyOwnership: {
      status: "not-verified",
      reason: "platform-side-readback-required",
      declaredAgencyId: foreign.agencyId,
    },
    operations: [
      {
        operationKey: `exporter:${action}_denied`,
        role: "exporter",
        agencyId: cfg.fixture.agencyId,
        action,
        resourceType: "trip_record_export",
        expectedOutcome: "denied",
        expectedReasonCode: refusal.errorCode,
        denialLayer: "service",
        expectedResourceId: foreign.jobId,
        expectedFilter: {},
        httpStatus: refusal.status,
        requestId: refusal.requestIdInfo.requestId,
        requestIdProvenance: refusal.requestIdInfo.provenance,
        observedAt: refusal.observedAt,
      },
    ],
  };
}

export async function dailyDispatch(page, cfg, row) {
  const { expect } = await import("@playwright/test");
  const validTime = (value) => {
    if (typeof value !== "string") return false;
    const m =
      /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
        value,
      );
    if (!m) return false;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const utc = new Date(Date.UTC(y, mo - 1, d));
    return (
      utc.getUTCFullYear() === y &&
      utc.getUTCMonth() === mo - 1 &&
      utc.getUTCDate() === d &&
      Number.isFinite(Date.parse(value))
    );
  };
  const formatTaipei = (value) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(value));
  check(Boolean(row), "detail-prerequisite");
  check(
    typeof row.order_no_masked === "string" &&
      row.order_no_masked.trim().length > 0 &&
      validTime(row.pickup_at) &&
      validTime(row.dropoff_at) &&
      Date.parse(row.pickup_at) <= Date.parse(row.dropoff_at) &&
      (row.plate_no_masked == null ||
        (typeof row.plate_no_masked === "string" &&
          row.plate_no_masked.trim().length > 0)),
    "daily-dispatch-trip-correlation-fields-required",
  );
  await visit(page, "/reports/daily-dispatch", cfg);
  for (const field of ["serviceDateFrom", "serviceDateTo"])
    await page.locator(`input[name="${field}"]`).fill(cfg.fixture.serviceDate);
  await Promise.all([
    page.waitForURL(
      (url) =>
        url.searchParams.get("serviceDateFrom") === cfg.fixture.serviceDate &&
        url.searchParams.get("serviceDateTo") === cfg.fixture.serviceDate,
    ),
    page.locator('button[type="submit"]').click(),
  ]);
  const pagesRead = [];
  const matches = [];
  const maskedCollisions = [];
  const incompleteCandidates = [];
  let totalPages = 1;
  let totalRows = 0;
  let expectedTotal;
  let expectedPageSize;
  for (let pageNo = 1; pageNo <= totalPages; pageNo++) {
    const query = new URLSearchParams({
      serviceDateFrom: cfg.fixture.serviceDate,
      serviceDateTo: cfg.fixture.serviceDate,
      ...(pageNo > 1 ? { page: String(pageNo) } : {}),
    });
    if (pageNo > 1) {
      await visit(page, `/reports/daily-dispatch?${query}`, cfg);
    }
    const result = await api(page, `reports/daily-dispatch-records?${query}`);
    pagesRead.push(pageNo);
    check(
      Array.isArray(result?.items) &&
        result.items.length > 0 &&
        result.items.every(
          (item) => item.service_date === cfg.fixture.serviceDate,
        ),
      "dated-daily-dispatch-data-required",
    );
    const pageSize = result.page_size;
    const total = result.total;
    check(
      Number.isSafeInteger(pageSize) &&
        pageSize > 0 &&
        Number.isSafeInteger(total) &&
        total >= result.items.length &&
        result.page === pageNo,
      "daily-dispatch-pagination-contract",
    );
    const computedPages = Math.max(1, Math.ceil(total / pageSize));
    if (pageNo === 1) {
      totalPages = computedPages;
      expectedTotal = total;
      expectedPageSize = pageSize;
    } else
      check(
        total === expectedTotal && pageSize === expectedPageSize,
        "daily-dispatch-pagination-contract",
      );
    check(totalPages <= 100, "daily-dispatch-pagination-bound");
    check(
      result.items.length ===
        Math.min(pageSize, total - (pageNo - 1) * pageSize),
      "daily-dispatch-pagination-contract",
    );
    totalRows += result.items.length;
    await expect(pageAlerts(page)).toHaveCount(0);
    await expect(page.locator("main tbody tr")).toHaveCount(
      result.items.length,
    );
    for (let i = 0; i < result.items.length; i++) {
      const item = result.items[i];
      const cells = page.locator("main tbody tr").nth(i).locator("td");
      await expect(cells.nth(0)).toHaveText(cfg.fixture.serviceDate);
      await expect(cells.nth(1)).toHaveText(item.order_no_masked);
      await expect(cells.nth(3)).toHaveText(item.service_product_code);
      await expect(cells.nth(11)).toHaveText(
        validTime(item.trip_completed_at)
          ? formatTaipei(item.trip_completed_at)
          : "Not provided",
      );
    }
    for (let i = 0; i < result.items.length; i++) {
      const item = result.items[i];
      if (
        item.order_no_masked !== row.order_no_masked ||
        item.final_status !== "completed"
      )
        continue;
      const hasTimes =
        validTime(item.trip_started_at) && validTime(item.trip_completed_at);
      const plateMissing =
        Boolean(row.plate_no_masked) &&
        (typeof item.final_plate_no_masked !== "string" ||
          item.final_plate_no_masked.trim().length === 0);
      if (!hasTimes || plateMissing) {
        incompleteCandidates.push({ page: pageNo, rowIndex: i });
        continue;
      }
      const sameTimes =
        Date.parse(item.trip_started_at) === Date.parse(row.pickup_at) &&
        Date.parse(item.trip_completed_at) === Date.parse(row.dropoff_at);
      const samePlate =
        !row.plate_no_masked ||
        item.final_plate_no_masked === row.plate_no_masked;
      const sameService =
        !row.service_product_code ||
        !item.service_product_code ||
        item.service_product_code === row.service_product_code;
      if (sameTimes && samePlate && sameService) {
        matches.push({ page: pageNo, rowIndex: i, item });
      } else {
        maskedCollisions.push({ page: pageNo, rowIndex: i, item });
      }
    }
  }
  check(totalRows === expectedTotal, "daily-dispatch-pagination-contract");
  check(
    incompleteCandidates.length === 0,
    "daily-dispatch-correlation-fields-missing",
  );
  check(matches.length <= 1, "daily-dispatch-duplicate-trip-match");
  if (matches.length === 0) {
    check(
      maskedCollisions.length === 0,
      "daily-dispatch-masked-order-collision",
    );
    check(false, "daily-dispatch-same-completed-order");
  }
  return {
    serviceDate: cfg.fixture.serviceDate,
    apiStatus: 200,
    rows: totalRows,
    pagesRead,
    matchedPage: matches[0].page,
    matchedRowIndex: matches[0].rowIndex,
    maskedCollisionsSkipped: maskedCollisions.length,
    uniqueTripMatch: true,
    uiMatchesApi: true,
  };
}

export async function probe(name, operation) {
  const cfg = config();
  const binding = JSON.parse(
    readFileSync(`${OUT}/runtime-before.json`, "utf8"),
  );
  check(
    binding.runtimeSha === cfg.runtimeSha &&
      binding.definitionSha === cfg.definitionSha,
    "probe-runtime-binding",
  );
  cfg.origin = binding.services.agency.origin;
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  const probeStartedAtMs = Date.now();
  const probeStartedPerfMs = performance.now();
  const result = {
    schemaVersion: 1,
    probe: name,
    ...cfg,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    checks: [],
    status: "running",
    startedAt: new Date(probeStartedAtMs).toISOString(),
  };
  const getRecordedCheck = (label) => {
    const matches = result.checks.filter((entry) => entry.check === label);
    if (matches.length === 0) return null;
    const reversed = [...matches].reverse();
    const failed = reversed.find((entry) => entry.status === "fail");
    if (failed) return { ...failed };
    const pending = reversed.find((entry) => entry.status === "pending");
    if (pending) return { ...pending };
    return { ...reversed[0] };
  };
  const record = async (label, action, options = {}) => {
    const checkStartPerfMs = performance.now();
    const startedOffsetMs = Math.max(
      0,
      Math.round(checkStartPerfMs - probeStartedPerfMs),
    );
    const buildTiming = () => ({
      startedOffsetMs,
      durationMs: Math.max(0, Math.round(performance.now() - checkStartPerfMs)),
    });
    try {
      const facts = await action();
      if (
        facts != null &&
        hasDisallowedReceiptLeaks(name, facts, { checkLabel: label })
      ) {
        result.checks.push({
          check: label,
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
          failureOrigin: "independent",
          ...buildTiming(),
        });
        return null;
      }
      const status =
        facts?.status === "fail"
          ? "fail"
          : facts?.status === "pending"
            ? "pending"
            : "pass";
      if (status === "fail") {
        const cascade = resolveCascadedSourceChecks(facts, getRecordedCheck);
        const entry = {
          check: label,
          ...facts,
          status: "fail",
          ...(cascade.failureOrigin === "cascading" && !facts?.reason
            ? { reason: CASCADING_FAILURE_REASON }
            : {}),
          failureOrigin: cascade.failureOrigin,
          ...(cascade.cascadedFrom.length > 0
            ? { cascadedFrom: cascade.cascadedFrom }
            : {}),
          ...buildTiming(),
        };
        if (hasDisallowedReceiptLeaks(name, entry, { checkLabel: label })) {
          result.checks.push({
            check: label,
            status: "fail",
            reason: "sensitive-field-detected-in-receipt",
            failureOrigin: "independent",
            ...buildTiming(),
          });
          return null;
        }
        result.checks.push(entry);
        return facts;
      }
      result.checks.push({
        check: label,
        ...facts,
        status,
        ...buildTiming(),
      });
      return facts;
    } catch (error) {
      const loginFailureReceipt = extractSafeLoginFailureReceipt(error);
      if (loginFailureReceipt) {
        const entry = {
          check: label,
          ...loginFailureReceipt,
          status: "fail",
          failureOrigin: "independent",
          ...buildTiming(),
        };
        if (hasDisallowedReceiptLeaks(name, entry, { checkLabel: label })) {
          result.checks.push({
            check: label,
            status: "fail",
            reason: "sensitive-field-detected-in-receipt",
            failureOrigin: "independent",
            ...buildTiming(),
          });
        } else {
          result.checks.push(entry);
        }
        return null;
      }
      const reason = classifyProbeFailureReason(error);
      const observedHttpStatus = extractObservedHttpStatus(error);
      const cascade = resolveThrownPrerequisiteCascade(
        reason,
        options?.prerequisiteChecks,
        getRecordedCheck,
      );
      const entry = {
        check: label,
        status: "fail",
        reason,
        ...(observedHttpStatus !== null
          ? { httpStatus: observedHttpStatus }
          : {}),
        failureOrigin: cascade.failureOrigin,
        ...(cascade.cascadedFrom.length > 0
          ? { cascadedFrom: cascade.cascadedFrom }
          : {}),
        ...buildTiming(),
      };
      if (hasDisallowedReceiptLeaks(name, entry, { checkLabel: label })) {
        result.checks.push({
          check: label,
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
          failureOrigin: "independent",
          ...buildTiming(),
        });
      } else {
        result.checks.push(entry);
      }
      return null;
    } finally {
      save(name, result);
    }
  };
  // Expose read-only access to the checks already recorded in this same run so
  // route-state receipts can bind coveredBy references to actual recorder
  // outcomes without re-running product actions or mutating result.checks.
  Object.defineProperties(record, {
    getCheck: {
      value: getRecordedCheck,
      enumerable: false,
    },
    getChecks: {
      value: () => result.checks.map((entry) => ({ ...entry })),
      enumerable: false,
    },
  });
  try {
    await operation(browser, cfg, record);
  } catch {
    result.checks.push({
      check: "probe-aborted",
      status: "fail",
      failureOrigin: "independent",
      startedOffsetMs: Math.max(
        0,
        Math.round(performance.now() - probeStartedPerfMs),
      ),
      durationMs: 0,
    });
  } finally {
    await browser.close();
    const hasFailed =
      result.checks.length === 0 ||
      result.checks.some((item) => item.status === "fail");
    const pendingChecks = result.checks
      .filter((item) => item.status === "pending")
      .map((item) => item.check);
    if (pendingChecks.length > 0) result.pendingChecks = pendingChecks;
    result.status = hasFailed
      ? "fail"
      : pendingChecks.length > 0
        ? "pending"
        : "pass";
    result.finishedAt = new Date().toISOString();
    save(name, result);
  }
  check(result.status !== "fail", "probe-has-failed-checks");
}

export async function main() {
  await probe("trip-record", async (browser, cfg, record) => {
    const windowStartedAt = new Date().toISOString();
    const roleBindings = {};
    const operations = [];
    for (const role of ["viewer", "exporter"]) {
      const opened = await recordNormalRoleLogin({
        browser,
        role,
        cfg,
        record,
        label: `${role}:normal-ui-login`,
        roleBindings,
      });
      if (!opened) continue;
      try {
        let row;
        await record(`${role}:R11-detail-refresh`, async () => {
          row = await readDetail(opened.page, cfg);
          return {
            fixtureSlot: "primary",
            recordId: row.record_id,
            orderId: row.order_id,
            tripId: row.trip_id,
            sameRecord: true,
            refreshed: true,
            routeSource: row.route.source,
            paymentStatus: row.payment_status,
            collectedFareMinor: row.collected_fare_minor,
            tollMinor: row.toll_minor,
            pickupAt: row.pickup_at,
            dropoffAt: row.dropoff_at,
            retainUntil: row.retain_until,
          };
        });
        await record(
          `${role}:R13-dated-daily-dispatch`,
          async () => {
            check(row, "detail-prerequisite");
            return dailyDispatch(opened.page, cfg, row);
          },
          { prerequisiteChecks: [`${role}:R11-detail-refresh`] },
        );
        const exportFacts = await record(
          `${role}:R11-controlled-export`,
          async () => {
            check(row, "detail-prerequisite");
            return exportRecord(
              opened.page,
              role,
              cfg,
              row,
              undefined,
              opened.roleBinding,
            );
          },
          { prerequisiteChecks: [`${role}:R11-detail-refresh`] },
        );
        if (Array.isArray(exportFacts?.operations)) {
          operations.push(...exportFacts.operations);
        }
        if (cfg.secondFixture) {
          const secondCfg = { ...cfg, fixture: cfg.secondFixture };
          let secondRow;
          await record(
            `${role}:R11-second-fixture-detail-refresh`,
            async () => {
              secondRow = await readDetail(opened.page, secondCfg);
              return {
                fixtureSlot: "secondary",
                recordId: secondRow.record_id,
                orderId: secondRow.order_id,
                tripId: secondRow.trip_id,
                sameRecord: true,
                refreshed: true,
                routeSource: secondRow.route.source,
                paymentStatus: secondRow.payment_status,
                collectedFareMinor: secondRow.collected_fare_minor,
                tollMinor: secondRow.toll_minor,
                pickupAt: secondRow.pickup_at,
                dropoffAt: secondRow.dropoff_at,
                retainUntil: secondRow.retain_until,
              };
            },
          );
          await record(
            `${role}:R13-second-fixture-dated-daily-dispatch`,
            async () => {
              check(secondRow, "second-detail-prerequisite");
              return dailyDispatch(opened.page, secondCfg, secondRow);
            },
            {
              prerequisiteChecks: [`${role}:R11-second-fixture-detail-refresh`],
            },
          );
        }
        if (role === "exporter") {
          for (const { label, action } of NON_OWNED_EXPORT_CHECKS) {
            const refusal = await record(label, () =>
              probeNonOwnedExportRefusal(opened.page, cfg, action),
            );
            if (Array.isArray(refusal?.operations))
              operations.push(...refusal.operations);
          }
        }
      } finally {
        await opened.context.close();
      }
    }
    await record("R11-access-audit-and-persistence", async () =>
      evaluatePlatformAdminAuditCheck(cfg, {
        window: {
          startedAt: windowStartedAt,
          finishedAt: new Date().toISOString(),
        },
        roleBindings,
        operations,
      }),
    );
  });
}

export async function selfTest() {
  const fixture = {
    agencyId: AGENCY,
    recordId: "mtr_fixture",
    orderId: "order_fixture",
    tripId: "trip_fixture",
    serviceDate: "2026-11-19",
  };
  const secondFixture = {
    agencyId: AGENCY,
    recordId: "mtr_fixture_2",
    orderId: "order_fixture_2",
    tripId: "trip_fixture_2",
    serviceDate: "2026-11-20",
  };
  assert.deepEqual(validateFixture(JSON.stringify(fixture)), fixture);
  assert.deepEqual(parseFixtureInput(JSON.stringify(fixture)), {
    fixture,
    secondFixture: null,
  });
  for (const dual of [
    [fixture, secondFixture],
    { ...fixture, secondFixture },
    { primary: fixture, secondFixture },
    { fixture, nullCollectedFixture: secondFixture },
  ]) {
    assert.deepEqual(parseFixtureInput(JSON.stringify(dual)), {
      fixture,
      secondFixture,
    });
  }
  assert.throws(
    () => parseFixtureInput(JSON.stringify([fixture, fixture])),
    /distinct-second-fixture-required/,
  );
  const foreignExportJob = { agencyId: "agency_other", jobId: "JOB-foreign" };
  assert.deepEqual(
    parseFixtureInput(JSON.stringify({ ...fixture, foreignExportJob })),
    { fixture, secondFixture: null, foreignExportJob },
  );
  for (const [delta, reason] of [
    [{ agencyId: AGENCY }, /foreign-export-agency-must-differ/],
    [{ jobId: "../../escape" }, /fixture-id/],
    [{ extra: "unexpected" }, /foreign-export-fields/],
  ])
    assert.throws(
      () =>
        parseFixtureInput(
          JSON.stringify({
            ...fixture,
            foreignExportJob: { ...foreignExportJob, ...delta },
          }),
        ),
      reason,
    );
  for (const action of ["export_status", "export_download"]) {
    const probeRefusal = (status, envelope, job = foreignExportJob) =>
      probeNonOwnedExportRefusal(
        {
          request: {
            get: async () => ({
              status: () => status,
              json: async () => envelope,
            }),
          },
        },
        {
          origin: "https://fixture.invalid",
          fixture,
          ...(job ? { foreignExportJob: job } : {}),
        },
        action,
      );
    const refused = { error: { code: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND" } };
    assert.equal(
      (await probeRefusal(404, refused)).claim,
      "non-owned-export-job-refused",
    );
    assert.equal((await probeRefusal(404, refused, null)).status, "pending");
    for (const [status, envelope] of [
      [404, { error: { code: "REPORT_JOB_NOT_FOUND" } }],
      [404, {}],
      [200, { data: {} }],
      [403, refused],
      [503, refused],
    ])
      await assert.rejects(() => probeRefusal(status, envelope));
  }
  for (const delta of [
    { agencyId: "customer" },
    { recordId: "../../escape" },
    { serviceDate: "2026-02-30" },
    { extra: "unexpected" },
  ])
    assert.throws(() =>
      validateFixture(JSON.stringify({ ...fixture, ...delta })),
    );
  assert.deepEqual(csvRows('a,b\r\n"a,""b""","x\ny"\r\n'), [
    ["a", "b"],
    ['a,"b"', "x\ny"],
  ]);
  assert.throws(() => csvRows('a\n"unterminated'));
  const row = {
    record_id: "r",
    order_id: "o",
    trip_id: "t",
    route: { source: "driver_gps" },
    collected_fare_minor: null,
    payment_status: "unknown",
    toll_minor: 0,
    retain_until: "2030-01-01T00:00:00Z",
  };
  const bytes = Buffer.from(
    "recordId,orderId,tripId,routeSource,collectedFareMinor,paymentStatus,tollMinor,retainUntil\r\nr,o,t,driver_gps,,unknown,0,2030-01-01T00:00:00Z\r\n",
  );
  assert.equal(assertCsv(bytes, sha256(bytes), row).csvRows, 1);
  assert.throws(() => assertCsv(bytes, "0".repeat(64), row));
  assert.throws(() =>
    assertCsv(bytes, sha256(bytes), { ...row, order_id: "other-order" }),
  );
  assert.throws(() =>
    assertCsv(bytes, sha256(bytes), { ...row, collected_fare_minor: 0 }),
  );
  assert.throws(() =>
    assertCsv(bytes, sha256(bytes), {
      ...row,
      route: { source: "unavailable" },
    }),
  );
  const service = {
    status: {
      latestReadyRevisionName: "ready",
      latestCreatedRevisionName: "ready",
      traffic: [{ percent: 100, revisionName: "ready" }],
      url: "https://drts-dev-api-example-uc.a.run.app",
    },
  };
  const deployed = {
    spec: {
      containers: [
        { env: [{ name: "DRTS_CANDIDATE_SHA", value: "a".repeat(40) }] },
      ],
    },
  };
  assert.equal(
    serviceBinding(service, deployed, "drts-dev-api", "a".repeat(40)).revision,
    "ready",
  );
  assert.throws(() =>
    serviceBinding(service, deployed, "drts-dev-api", "b".repeat(40)),
  );
  assert.throws(() =>
    serviceBinding(
      { status: { ...service.status, traffic: [] } },
      deployed,
      "drts-dev-api",
      "a".repeat(40),
    ),
  );
  assert.throws(() =>
    serviceBinding(
      { status: { ...service.status, url: "http://localhost:3012" } },
      deployed,
      "drts-dev-api",
      "a".repeat(40),
    ),
  );
  const serviceDate = "2026-11-20";
  const maskOrder = (orderNo) =>
    `${orderNo.slice(0, 3)}...${orderNo.slice(-2)}`;
  const bookedNo = "ORD-20261120-A00117";
  const collidingNo = "ORD-20261120-B00217";
  assert.equal(maskOrder(bookedNo), maskOrder(collidingNo));
  const detail = {
    order_no_masked: maskOrder(bookedNo),
    pickup_at: "2026-11-20T03:30:00Z",
    dropoff_at: "2026-11-20T03:55:00Z",
  };
  const makeRow = (orderNo, start, end, status = "completed") => ({
    service_date: serviceDate,
    order_no_masked: maskOrder(orderNo),
    service_product_code: "multi_taxi_direct",
    final_status: status,
    trip_started_at: start,
    trip_completed_at: end,
  });
  const sourceText = readFileSync(new URL(import.meta.url), "utf8");
  const dailySource = sourceText
    .slice(
      sourceText.indexOf("async function dailyDispatch("),
      sourceText.indexOf("export async function probe("),
    )
    .trim();
  const importLine = 'const { expect } = await import("@playwright/test");';
  assert.equal(dailySource.split(importLine).length, 2);
  const bindDaily = new Function(
    "expect",
    "visit",
    "api",
    "check",
    "pageAlerts",
    `return (${dailySource.replace(importLine, "")})`,
  );
  const runDailyPages = async (
    pages,
    detailRow = detail,
    uiOverride = null,
  ) => {
    const reads = [];
    let currentUrl = new URL("https://fixture.invalid/reports/daily-dispatch");
    for (const field of ["serviceDateFrom", "serviceDateTo"])
      currentUrl.searchParams.set(field, serviceDate);
    const expectStub = (locator) => ({
      toHaveCount: async (n) => assert.equal(locator.count, n),
      toHaveText: async (text) => assert.equal(locator.value, text),
    });
    const visitStub = async (_page, path) => {
      currentUrl = new URL(path, "https://fixture.invalid/");
      for (const field of ["serviceDateFrom", "serviceDateTo"])
        if (!currentUrl.searchParams.has(field))
          currentUrl.searchParams.set(field, serviceDate);
    };
    const apiStub = async (_page, path) => {
      const pageNo = Number(
        new URL(path, "https://fixture.invalid/").searchParams.get("page") || 1,
      );
      reads.push(pageNo);
      return {
        page: pageNo,
        page_size: pages[0]?.length || 1,
        total: pages.flat().length,
        items: pages[pageNo - 1] ?? [],
      };
    };
    const pageStub = {
      url: () => currentUrl.toString(),
      waitForURL: async (condition) => assert.ok(condition(currentUrl)),
      getByRole: () => ({ count: 0 }),
      locator(selector) {
        if (selector !== "main tbody tr")
          return { fill: async () => {}, click: async () => {} };
        const pageNo = Number(currentUrl.searchParams.get("page") || 1);
        const uiRows = uiOverride?.[pageNo - 1] ?? pages[pageNo - 1] ?? [];
        return {
          count: uiRows.length,
          nth(i) {
            const item = uiRows[i];
            const completedText =
              item?.trip_completed_at &&
              Number.isFinite(Date.parse(item.trip_completed_at))
                ? taipeiTime(item.trip_completed_at, "en")
                : undefined;
            const values = [
              item?.service_date ?? serviceDate,
              item?.order_no_masked,
              null,
              item?.service_product_code,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              completedText,
            ];
            return {
              locator: () => ({
                nth: (column) => ({ value: values[column] }),
              }),
            };
          },
        };
      },
    };
    const fn = bindDaily(expectStub, visitStub, apiStub, check, (page) =>
      page.getByRole("alert"),
    );
    return fn(pageStub, { fixture: { serviceDate } }, detailRow);
  };
  const correctRow = makeRow(bookedNo, detail.pickup_at, detail.dropoff_at);
  const collidingRow = makeRow(
    collidingNo,
    "2026-11-20T07:12:00Z",
    "2026-11-20T07:38:00Z",
  );
  const otherRow = makeRow(
    "ORD-20261120-C00435",
    collidingRow.trip_started_at,
    collidingRow.trip_completed_at,
  );
  const singlePagePass = await runDailyPages([[correctRow]]);
  assert.equal(singlePagePass.matchedPage, 1);
  assert.deepEqual(singlePagePass.pagesRead, [1]);
  await assert.rejects(
    () => runDailyPages([[collidingRow]]),
    /daily-dispatch-masked-order-collision/,
  );
  const pageTwoPass = await runDailyPages([
    [otherRow, collidingRow],
    [correctRow],
  ]);
  assert.equal(pageTwoPass.matchedPage, 2);
  assert.equal(pageTwoPass.maskedCollisionsSkipped, 1);
  assert.deepEqual(pageTwoPass.pagesRead, [1, 2]);
  await assert.rejects(
    () => runDailyPages([[correctRow], [correctRow]]),
    /daily-dispatch-duplicate-trip-match/,
  );
  await assert.rejects(
    () => runDailyPages([[makeRow(bookedNo, null, detail.dropoff_at)]]),
    /daily-dispatch-correlation-fields-missing/,
  );
  await assert.rejects(
    () =>
      runDailyPages([[correctRow]], {
        ...detail,
        pickup_at: null,
      }),
    /daily-dispatch-trip-correlation-fields-required/,
  );
  // Socket-free request-id provenance, refusal receipt separation & audit checks.
  assert.equal(
    extractProvenRequestId({
      sentRequestId: "req-bff-1",
      forwardedToApi: false,
      responseEnvelope: { error: { trace_id: "trace-only" } },
      status: 403,
    }).requestId,
    null,
  );
  assert.equal(
    extractProvenRequestId({
      sentRequestId: null,
      forwardedToApi: true,
      responseEnvelope: { data: {}, meta: { request_id: "random-uuid" } },
      status: 200,
    }).requestId,
    null,
  );
  assert.equal(
    extractProvenRequestId({
      sentRequestId: "req-api-1",
      forwardedToApi: true,
      responseEnvelope: { data: {}, meta: { request_id: "req-api-1" } },
      status: 200,
    }).requestId,
    "req-api-1",
  );
  const refusalReceipt = buildViewerExportRefusalReceipt({
    agencyId: AGENCY,
    scope: { recordId: "r1", orderId: "o1", tripId: "t1" },
    preview: {
      status: 403,
      errorCode: "AUTH_SCOPE_DENIED",
      requestIdInfo: {
        requestId: null,
        provenance: "unavailable-bff-proxy-strips-x-request-id",
      },
      observedAt: "2026-11-20T04:00:00.000Z",
    },
    create: {
      status: 403,
      errorCode: "AUTH_SCOPE_DENIED",
      requestIdInfo: {
        requestId: null,
        provenance: "unavailable-bff-proxy-strips-x-request-id",
      },
      observedAt: "2026-11-20T04:00:01.000Z",
    },
  });
  assert.throws(
    () => buildViewerExportRefusalReceipt({ agencyId: AGENCY }),
    /observed-viewer-refusal-required/,
  );
  assert.equal("jobCreated" in refusalReceipt, false);
  assert.equal(refusalReceipt.status, "pending");
  assert.equal(refusalReceipt.observedRefusal.status, "verified");
  assert.equal(refusalReceipt.persistenceVerification.status, "pending");
  assertNoSensitiveReceiptFields(refusalReceipt);

  const runtimeSha = "c".repeat(40);
  const window = {
    startedAt: "2026-11-20T04:00:00.000Z",
    finishedAt: "2026-11-20T04:01:00.000Z",
  };
  const viewerBinding = {
    role: "viewer",
    agencyId: AGENCY,
    principalId: "principal-viewer",
    membershipId: "membership-viewer",
    sessionId: "sess-viewer",
    roles: ["agency_viewer"],
  };
  const viewerCreateOp = {
    operationKey: "viewer:export_create",
    role: "viewer",
    agencyId: AGENCY,
    action: "export_create",
    resourceType: "trip_record_export",
    expectedOutcome: "denied",
    expectedReasonCode: "AUTH_SCOPE_DENIED",
    denialLayer: "guard",
    expectedResourceId: null,
    expectedFilter: {},
    httpStatus: 403,
    requestId: "req-viewer-create",
    requestIdProvenance: "confirmed-x-request-id",
    observedAt: "2026-11-20T04:00:10.000Z",
  };
  const viewerAuditRow = {
    access_id: "acc-viewer-1",
    occurred_at: "2026-11-20T04:00:09.800Z",
    agency_id: AGENCY,
    principal_id: "principal-viewer",
    membership_id: "membership-viewer",
    session_id: "sess-viewer",
    action: "export_create",
    resource_type: "trip_record_export",
    route_key: "agency:trip-records:export:POST",
    resource_id: null,
    filter: {},
    row_count: null,
    total_count: null,
    outcome: "denied",
    reason_code: "AUTH_SCOPE_DENIED",
    export_manifest_hash: null,
    request_id: "req-viewer-create",
    source_ip_prefix: "198.51.100.0/24",
    user_agent_hash: "sha256:" + "0".repeat(64),
  };
  const validAuditEvidence = {
    runtimeSha,
    agencyId: AGENCY,
    collectedAt: "2026-11-20T04:00:30.000Z",
    window,
    records: [viewerAuditRow],
  };
  assert.equal(
    evaluateAgencyAccessAuditEvidence({
      expectedRuntimeSha: runtimeSha,
      expectedAgencyId: AGENCY,
      window,
      roleBindings: { viewer: viewerBinding },
      operations: [viewerCreateOp],
      auditEvidence: validAuditEvidence,
      persistenceEvidence: null,
    }).status,
    "pending",
  );
  assert.equal(
    evaluateAgencyAccessAuditEvidence({
      expectedRuntimeSha: runtimeSha,
      expectedAgencyId: AGENCY,
      window,
      roleBindings: { viewer: viewerBinding },
      operations: [viewerCreateOp],
      auditEvidence: {
        ...validAuditEvidence,
        runtimeSha: "d".repeat(40),
      },
      persistenceEvidence: { runtimeSha, agencyId: AGENCY, jobs: [] },
    }).status,
    "fail",
  );
  assert.equal(
    evaluateAgencyAccessAuditEvidence({
      expectedRuntimeSha: runtimeSha,
      expectedAgencyId: AGENCY,
      window,
      roleBindings: { viewer: viewerBinding },
      operations: [viewerCreateOp],
      auditEvidence: validAuditEvidence,
      persistenceEvidence: {
        runtimeSha,
        agencyId: AGENCY,
        jobs: [
          {
            jobId: "JOB-bad",
            agencyId: AGENCY,
            requestedByPrincipalId: "principal-viewer",
          },
        ],
      },
    }).status,
    "fail",
  );
  const minimalEmptyPersistenceRes = evaluateAgencyAccessAuditEvidence({
    expectedRuntimeSha: runtimeSha,
    expectedAgencyId: AGENCY,
    window,
    roleBindings: { viewer: viewerBinding },
    operations: [viewerCreateOp],
    auditEvidence: validAuditEvidence,
    persistenceEvidence: { runtimeSha, agencyId: AGENCY, jobs: [] },
  });
  assert.equal(minimalEmptyPersistenceRes.status, "pending");
  assert.equal(
    minimalEmptyPersistenceRes.viewerNoJobCreatedPersistence
      .authoritativeNoJobCreatedVerified,
    false,
  );
  const completeZeroJobsRes = evaluateAgencyAccessAuditEvidence({
    expectedRuntimeSha: runtimeSha,
    expectedAgencyId: AGENCY,
    window,
    roleBindings: { viewer: viewerBinding },
    operations: [viewerCreateOp],
    auditEvidence: validAuditEvidence,
    persistenceEvidence: {
      runtimeSha,
      agencyId: AGENCY,
      collectedAt: "2026-11-20T04:00:30.000Z",
      window,
      queryScope: {
        source: "admin.phase1_report_jobs",
        jobType: "multi_taxi_trip_records",
        agencyId: AGENCY,
        requestedByActorId: viewerBinding.principalId,
      },
      jobs: [],
    },
  });
  assert.equal(completeZeroJobsRes.status, "pass");
  assert.equal(
    completeZeroJobsRes.viewerNoJobCreatedPersistence
      .authoritativeNoJobCreatedVerified,
    true,
  );
  const incompleteFourStatusZeroJobsRes = evaluateAgencyAccessAuditEvidence({
    expectedRuntimeSha: runtimeSha,
    expectedAgencyId: AGENCY,
    window,
    roleBindings: { viewer: viewerBinding },
    operations: [viewerCreateOp],
    auditEvidence: validAuditEvidence,
    persistenceEvidence: {
      runtimeSha,
      agencyId: AGENCY,
      collectedAt: "2026-11-20T04:00:30.000Z",
      window,
      queryScope: {
        source: "admin.phase1_report_jobs",
        jobType: "multi_taxi_trip_records",
        agencyId: AGENCY,
        requestedByActorId: viewerBinding.principalId,
        statuses: ["pending", "running", "completed", "failed"],
      },
      jobs: [],
    },
  });
  assert.equal(incompleteFourStatusZeroJobsRes.status, "pending");
  assert.equal(
    incompleteFourStatusZeroJobsRes.viewerNoJobCreatedPersistence
      .authoritativeNoJobCreatedVerified,
    false,
  );
  const sixStatusZeroJobsRes = evaluateAgencyAccessAuditEvidence({
    expectedRuntimeSha: runtimeSha,
    expectedAgencyId: AGENCY,
    window,
    roleBindings: { viewer: viewerBinding },
    operations: [viewerCreateOp],
    auditEvidence: validAuditEvidence,
    persistenceEvidence: {
      runtimeSha,
      agencyId: AGENCY,
      collectedAt: "2026-11-20T04:00:30.000Z",
      window,
      queryScope: {
        source: "admin.phase1_report_jobs",
        jobType: "multi_taxi_trip_records",
        agencyId: AGENCY,
        requestedByActorId: viewerBinding.principalId,
        statuses: [
          "pending",
          "queued",
          "running",
          "completed",
          "failed",
          "expired",
        ],
      },
      jobs: [],
    },
  });
  assert.equal(sixStatusZeroJobsRes.status, "pass");
  assert.equal(
    sixStatusZeroJobsRes.viewerNoJobCreatedPersistence
      .authoritativeNoJobCreatedVerified,
    true,
  );
  assert.equal(
    evaluateAgencyAccessAuditEvidence({
      expectedRuntimeSha: runtimeSha,
      expectedAgencyId: AGENCY,
      window,
      roleBindings: { viewer: viewerBinding },
      operations: [
        {
          ...viewerCreateOp,
          expectedReasonCode: "MULTI_TAXI_EXPORT_OWNER_MISMATCH",
        },
      ],
      auditEvidence: {
        ...validAuditEvidence,
        records: [
          {
            ...viewerAuditRow,
            reason_code: "MULTI_TAXI_EXPORT_OWNER_MISMATCH",
          },
        ],
      },
      persistenceEvidence: null,
    }).status,
    "fail",
  );
  // Socket-free login failure classification & receipt sanitization controls.
  assert.equal(normalizeHttpStatus(200), 200);
  assert.equal(normalizeHttpStatus("401"), null);
  assert.equal(normalizeHttpStatus(600), null);
  assert.deepEqual(classifyNormalPasswordLoginStatus(200), {
    ok: true,
    httpStatus: 200,
    hasHttpResponse: true,
    failureClass: null,
    reason: null,
  });
  for (const [status, failureClass] of [
    [401, LOGIN_FAILURE_CLASSES.HTTP_401],
    [403, LOGIN_FAILURE_CLASSES.HTTP_403],
    [429, LOGIN_FAILURE_CLASSES.HTTP_429],
    [502, LOGIN_FAILURE_CLASSES.HTTP_5XX],
  ]) {
    const classified = classifyNormalPasswordLoginResponse({
      status: () => status,
    });
    assert.deepEqual(classified, {
      ok: false,
      httpStatus: status,
      hasHttpResponse: true,
      failureClass,
      reason: `normal-password-login-http-${status}`,
    });
    assertNoSensitiveReceiptFields(
      buildDeidentifiedLoginFailureReceipt({
        role: "viewer",
        step: "password-login",
        httpStatus: classified.httpStatus,
        failureClass: classified.failureClass,
      }),
    );
  }
  const missingResp = classifyNormalPasswordLoginResponse(null);
  assert.deepEqual(missingResp, {
    ok: false,
    httpStatus: null,
    hasHttpResponse: false,
    failureClass: LOGIN_FAILURE_CLASSES.NO_HTTP_RESPONSE,
    reason: "normal-password-login-no-http-response",
  });
  assertNoSensitiveReceiptFields(
    buildDeidentifiedLoginFailureReceipt({
      role: "exporter",
      step: "password-login",
      httpStatus: missingResp.httpStatus,
      failureClass: missingResp.failureClass,
    }),
  );
  assert.equal(
    buildDeidentifiedLoginFailureReceipt({
      role: "viewer",
      step: "password-login",
      httpStatus: 403,
      failureClass: LOGIN_FAILURE_CLASSES.HTTP_403,
      reason: "synth-viewer-secret-value",
    }).reason,
    "normal-password-login-http-403",
  );
  assert.equal(
    buildDeidentifiedLoginFailureReceipt({
      role: "viewer",
      step: "password-login",
      httpStatus: null,
      failureClass: LOGIN_FAILURE_CLASSES.LOGIN_STEP_FAILED,
      reason: "synth-viewer-secret-value",
    }).reason,
    "native-browser-or-contract-check-failed",
  );
  // Trusted fixed check codes for visit-login, session-check, and session-binding.
  assert.deepEqual(
    buildDeidentifiedLoginFailureReceipt({
      role: "viewer",
      step: "visit-login",
      httpStatus: 503,
      reason: "synth-viewer-secret-value",
    }),
    {
      role: "viewer",
      step: "visit-login",
      httpStatus: 503,
      hasHttpResponse: true,
      failureClass: LOGIN_FAILURE_CLASSES.LOGIN_STEP_FAILED,
      reason: LOGIN_CHECK_CODES.UI_HTTP_200_REQUIRED,
    },
  );
  for (const [step, httpStatus, checkCode] of [
    ["visit-login", 200, LOGIN_CHECK_CODES.SERVED_UI_SHA_MISMATCH],
    ["visit-login", 200, LOGIN_CHECK_CODES.UNEXPECTED_UI_REDIRECT],
    ["session-check", 200, LOGIN_CHECK_CODES.API_ENVELOPE_OBJECT_REQUIRED],
    ["session-check", 200, LOGIN_CHECK_CODES.API_DATA_ENVELOPE],
    ["session-binding", 200, LOGIN_CHECK_CODES.ROLE_SESSION_AGENCY_BINDING],
    ["session-binding", 200, LOGIN_CHECK_CODES.ROLE_SESSION_PERMISSIONS],
    [
      "session-binding",
      200,
      LOGIN_CHECK_CODES.SENSITIVE_FIELD_DETECTED_IN_RECEIPT,
    ],
  ]) {
    assert.equal(
      buildDeidentifiedLoginFailureReceipt({
        role: "viewer",
        step,
        httpStatus,
        checkCode,
        reason: "synth-viewer-secret-value",
      }).reason,
      checkCode,
    );
  }
  assert.equal(
    buildDeidentifiedLoginFailureReceipt({
      role: "viewer",
      step: "session-binding",
      httpStatus: 200,
      reason: LOGIN_CHECK_CODES.SENSITIVE_FIELD_DETECTED_IN_RECEIPT,
    }).reason,
    "native-browser-or-contract-check-failed",
  );
  assert.equal(
    buildDeidentifiedLoginFailureReceipt({
      role: "viewer",
      step: "session-check",
      httpStatus: 200,
      checkCode: LOGIN_CHECK_CODES.SENSITIVE_FIELD_DETECTED_IN_RECEIPT,
    }).reason,
    "native-browser-or-contract-check-failed",
  );
  assert.equal(
    buildDeidentifiedLoginFailureReceipt({
      role: "viewer",
      step: "session-binding",
      httpStatus: 200,
      checkCode: "synth-viewer-secret-value",
    }).reason,
    "native-browser-or-contract-check-failed",
  );
  assert.equal(
    buildDeidentifiedLoginFailureReceipt({
      role: "viewer",
      step: "visit-login",
      httpStatus: 200,
      checkCode: LOGIN_CHECK_CODES.UI_HTTP_200_REQUIRED,
    }).reason,
    "native-browser-or-contract-check-failed",
  );
  // Socket-free probe failure classification controls (real Playwright 1.59.1 Call log shapes).
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        'page.goto: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://fixture.invalid/reports/complaints?token=fake-secret"',
      ),
    ),
    PROBE_FAILURE_CODES.NAVIGATION_TIMEOUT,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "apiRequestContext.get: Timeout 1500ms exceeded.\nCall log:\n  - → GET http://127.0.0.1:45227/slow",
      ),
    ),
    PROBE_FAILURE_CODES.REQUEST_TIMEOUT,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        'page.waitForResponse: Timeout 1500ms exceeded while waiting for event "response"\n=========================== logs ===========================\nwaiting for response "**/never"\n============================================================',
      ),
    ),
    PROBE_FAILURE_CODES.REQUEST_TIMEOUT,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "apiRequestContext.get: Max redirect count exceeded\nCall log:\n  21 × → GET http://127.0.0.1:37355/loop\n    - ← 302 Found",
      ),
    ),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "apiRequestContext.get: aborted\nCall log:\n  - → GET http://127.0.0.1:37355/partial\n  - ← 200 OK\n    - content-length: 999",
      ),
    ),
    PROBE_FAILURE_CODES.CONNECTION_FAILED,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByRole('button')\n    - locator resolved to <button>Go</button>\n  - attempting click action\n    2 × waiting for element to be visible, enabled and stable\n      - element is visible, enabled and stable\n      - scrolling into view if needed\n      - done scrolling\n      - <div>cover</div> intercepts pointer events\n    - retrying click action",
      ),
    ),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator('button')\n    - locator resolved to <button>Go</button>\n  - attempting click action\n    2 × waiting for element to be visible, enabled and stable\n      - element is not stable\n    - retrying click action",
      ),
    ),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        'locator.fill: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator(\'input[name=a]\')\n    - locator resolved to <input name="a" readonly/>\n    - fill("a")\n  - attempting fill action\n    2 × waiting for element to be visible, enabled and editable\n      - element is not editable\n    - retrying fill action',
      ),
    ),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "expect(locator).toBeVisible() failed\n\nLocator: getByRole('heading', { name: 'Trips', exact: true })\nExpected: visible\nTimeout: 1200ms\nError: element(s) not found\n\nCall log:\n  - Expect \"to.be.visible\" with timeout 1200ms\n  - waiting for getByRole('heading', { name: 'Trips', exact: true })",
      ),
    ),
    PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "expect(locator).toHaveText(expected) failed\n\nLocator:  locator('main').getByRole('alert')\nExpected: \"Trips\"\nTimeout:  1200ms\nError: element(s) not found\n\nCall log:\n  - Expect \"to.have.text\" with timeout 1200ms\n  - waiting for locator('main').getByRole('alert')",
      ),
    ),
    PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        'expect(locator).toHaveText(expected) failed\n\nLocator:  locator(\'h1\')\nExpected: "Trips"\nReceived: "Wrong Heading"\nTimeout:  1200ms\n\nCall log:\n  - Expect "to.have.text" with timeout 1200ms\n  - waiting for locator(\'h1\')\n    5 × locator resolved to <h1>Wrong Heading</h1>\n      - unexpected value "Wrong Heading"',
      ),
    ),
    PROBE_FAILURE_CODES.TEXT_MISMATCH,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "expect(locator).toHaveText(expected) failed\n\nLocator:  locator('main').getByRole('alert')\nExpected: \"Expected copy\"\nReceived: \"Request failed with status code 404\"\nTimeout:  1200ms\n\nCall log:\n  - Expect \"to.have.text\" with timeout 1200ms\n  - waiting for locator('main').getByRole('alert')",
      ),
    ),
    PROBE_FAILURE_CODES.TEXT_MISMATCH,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "expect(locator).toHaveCount(expected) failed\n\nLocator:  locator('main').getByRole('alert')\nExpected: 2\nReceived: 0\nTimeout:  1200ms\n\nCall log:\n  - Expect \"to.have.count\" with timeout 1200ms\n  - waiting for locator('main').getByRole('alert')",
      ),
    ),
    PROBE_FAILURE_CODES.ELEMENT_NOT_FOUND,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "expect(locator).toHaveCount(expected) failed\n\nLocator:  locator('main tbody tr')\nExpected: 1\nReceived: 2\nTimeout:  1200ms\n\nCall log:\n  - Expect \"to.have.count\" with timeout 1200ms\n  - waiting for locator('main tbody tr')",
      ),
    ),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "expect(locator).toHaveCount(expected) failed\n\nLocator:  locator('main').getByRole('alert')\nExpected: 0\nReceived: 1\nTimeout:  1200ms\n\nCall log:\n  - Expect \"to.have.count\" with timeout 1200ms\n  - waiting for locator('main').getByRole('alert')",
      ),
    ),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "expect(locator).toBeVisible() failed\n\nLocator: getByRole('heading', { name: 'Trips', exact: true })\nExpected: visible\nError: strict mode violation: getByRole('heading', { name: 'Trips', exact: true }) resolved to 2 elements:\n    1) <h1>Trips</h1>\n    2) <h1>Trips</h1>\n\nCall log:\n  - Expect \"to.be.visible\" with timeout 1200ms\n  - waiting for getByRole('heading', { name: 'Trips', exact: true })",
      ),
    ),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        "locator.click: Target page, context or browser has been closed\nCall log:\n  - waiting for locator('nope')",
      ),
    ),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  assert.equal(
    classifyProbeFailureReason(
      new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }),
    ),
    PROBE_FAILURE_CODES.CONNECTION_FAILED,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error("net::ERR_HTTP_RESPONSE_CODE_FAILURE"),
    ),
    PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error(
        `${String.fromCharCode(27)}[2mexpect(${String.fromCharCode(27)}[22m${String.fromCharCode(27)}[31mapiResponse${String.fromCharCode(27)}[39m${String.fromCharCode(27)}[2m).${String.fromCharCode(27)}[22mtoBeOK${String.fromCharCode(27)}[2m()${String.fromCharCode(27)}[22m failed`,
      ),
    ),
    PROBE_FAILURE_CODES.HTTP_STATUS_MISMATCH,
  );
  for (const preserved of [
    "observed-viewer-refusal-required",
    "viewer-refusal-persistence-override-not-allowed",
    "api-error-envelope-unexpected-data",
  ]) {
    assert.equal(classifyProbeFailureReason(new Error(preserved)), preserved);
  }
  assert.equal(
    classifyProbeFailureReason(new Error("synth-viewer-secret-value")),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  assert.equal(
    classifyProbeFailureReason(
      new Error("unexpected raw error fake-agency-secret@example.invalid"),
    ),
    PROBE_FAILURE_CODES.UNKNOWN,
  );
  let trustedError;
  try {
    check(false, "detail-prerequisite");
  } catch (caught) {
    trustedError = caught;
  }
  assert.equal(classifyProbeFailureReason(trustedError), "detail-prerequisite");
  console.log(
    "PASS: socket-free fixture, runtime, RFC4180, CSV bytes/hash/readback, masked collision, pagination, null/zero and non-owned export refusal controls",
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (process.argv[2] === "--self-test") await selfTest();
    else if (["--runtime-before", "--runtime-after"].includes(process.argv[2]))
      runtime(process.argv[2].slice(10));
    else await main();
  } catch {
    console.error(
      "Agency shared probe failed; inspect allowlisted result checkpoints (no raw errors retained).",
    );
    process.exitCode = 1;
  }
}
