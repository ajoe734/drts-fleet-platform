#!/usr/bin/env node

/**
 * verify-tenant-google-login-entry.mjs
 *
 * Read-only (GET-only, redirect: "manual") verifier for the shared dev
 * Tenant Console and Enterprise Dispatch Google OIDC login entries.
 *
 * Checks:
 *  1. Before/after x-drts-candidate-sha consistency across both origins
 *     (invalidates the run if either service drifts or lacks a full 40-hex SHA).
 *  2. GET /api/auth/tenant/login?redirect_uri=/bookings without following redirects:
 *     - HTTP 302/307 (never 200)
 *     - Cache-Control includes no-store
 *     - drts_tenant_oidc_state cookie with HttpOnly and Secure; no session cookie
 *     - Location is strictly https://accounts.google.com with response_type=code,
 *       scope including openid/profile/email, code_challenge_method=S256,
 *       code_challenge, nonce, state, client_id, and
 *       redirect_uri === <origin>/api/auth/tenant/callback.
 *  3. Callback negative checks (all must avoid issuing a session cookie):
 *     - missing code -> 400
 *     - code + state without cookie -> 400
 *     - code + mismatched state with login state cookie ->
 *       302/307 to <origin>/login (tenant) or <origin>/auth-required (enterprise)
 *       with ?error=AUTH_STATE_MISMATCH
 *  4. Unauthenticated GET to the issued Google authorization URL, following
 *     redirects strictly within https://accounts.google.com to classify Google's
 *     response as accepted / rejected / indeterminate.
 *
 * Never outputs raw state, nonce, cookie, code, or code_challenge values.
 * Does not modify OAuth, IAM, DNS, deployment configs, or use any Google account.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_TENANT_ORIGIN =
  "https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app";
export const DEFAULT_ENTERPRISE_ORIGIN =
  "https://drts-dev-enterprise-dispatch-web-r6ykdme3wa-uc.a.run.app";
export const EXPECTED_GOOGLE_HOST = "accounts.google.com";
export const EXPECTED_STATE_COOKIE_NAME = "drts_tenant_oidc_state";
export const SESSION_COOKIE_NAME = "drts_tenant_session";
export const LOGIN_INIT_PATH = "/api/auth/tenant/login?redirect_uri=/bookings";
export const CALLBACK_PATH = "/api/auth/tenant/callback";
export const REQUIRED_SCOPES = ["openid", "profile", "email"];
export const FULL_SHA_REGEX = /^[0-9a-f]{40}$/i;
const CODE_CHALLENGE_REGEX = /^[A-Za-z0-9_-]{43,128}$/;
const MAX_GOOGLE_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_GOOGLE_HOPS = 5;

const SIGN_IN_PATH_REGEX =
  /^\/(v3\/signin\/(identifier|accountchooser|confirmidentifier)|o\/oauth2\/v2\/auth\/oauthchooseaccount|signin\/v2\/identifier|AccountChooser|InteractiveLogin\/signinchooser)(\/|$)/i;
const ERROR_PATH_REGEX = /(\/error|\/rejected)(\/|$)/i;
const OAUTH_ERROR_MARKER_REGEX =
  /(unauthorized_client|invalid_request|Authorization Error|Access blocked|Error 400)/i;
const CHALLENGE_MARKER_REGEX =
  /(sorry\/index|unusual traffic|our systems have detected|class="g-recaptcha")/i;
const SIGN_IN_TITLE_REGEX =
  /<title[^>]*>[^<]*(Sign in|Google Accounts|登入)[^<]*<\/title>/i;
const SIGN_IN_BODY_REGEX =
  /flowName=GeneralOAuthFlow|oauthchooseaccount|accounts\.google\.com\/v3\/signin/i;

function normalizeOrigin(rawOrigin) {
  if (typeof rawOrigin !== "string" || rawOrigin.trim().length === 0) {
    throw new Error("Origin must be a non-empty URL string");
  }
  const parsed = new URL(rawOrigin.trim());
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported origin protocol: ${parsed.protocol}`);
  }
  return parsed.origin;
}

function randomHex(byteCount = 12) {
  return randomBytes(byteCount).toString("hex");
}

function registerSensitive(sensitiveSink, value) {
  if (sensitiveSink && typeof value === "string" && value.trim().length >= 8) {
    sensitiveSink.add(value.trim());
  }
}

export async function readonlyGet(
  fetchImpl,
  url,
  { headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  return fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function splitCombinedSetCookieHeader(headerValue) {
  const cookies = [];
  let start = 0;
  let inExpires = false;

  for (let i = 0; i < headerValue.length; i++) {
    const remaining = headerValue.slice(i);
    if (!inExpires && /^expires=/i.test(remaining)) {
      inExpires = true;
      continue;
    }
    const ch = headerValue[i];
    if (inExpires && ch === ";") {
      inExpires = false;
      continue;
    }
    if (!inExpires && ch === ",") {
      const part = headerValue.slice(start, i).trim();
      if (part) cookies.push(part);
      start = i + 1;
    }
  }
  const tail = headerValue.slice(start).trim();
  if (tail) cookies.push(tail);
  return cookies;
}

export function extractSetCookies(headers) {
  let rawLines = [];
  if (headers && typeof headers.getSetCookie === "function") {
    rawLines = headers.getSetCookie();
  } else if (headers && typeof headers.get === "function") {
    const combined = headers.get("set-cookie");
    if (combined) {
      rawLines = splitCombinedSetCookieHeader(combined);
    }
  }

  return rawLines
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const segments = line
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      const first = segments[0] ?? "";
      const eqIndex = first.indexOf("=");
      const name = eqIndex >= 0 ? first.slice(0, eqIndex).trim() : first;
      const value = eqIndex >= 0 ? first.slice(eqIndex + 1) : "";
      const attributes = {};
      for (const attr of segments.slice(1)) {
        const attrEq = attr.indexOf("=");
        if (attrEq >= 0) {
          attributes[attr.slice(0, attrEq).trim().toLowerCase()] = attr
            .slice(attrEq + 1)
            .trim();
        } else {
          attributes[attr.toLowerCase()] = true;
        }
      }
      return {
        name,
        value,
        attributes,
        rawPair: eqIndex >= 0 ? `${name}=${value}` : name,
      };
    });
}

export function hasSessionCookie(headers) {
  const cookies = extractSetCookies(headers);
  return cookies.some(
    (c) =>
      c.name.toLowerCase() === SESSION_COOKIE_NAME || /session/i.test(c.name),
  );
}

export async function readCandidateSha(
  fetchImpl,
  origin,
  timeoutMs = DEFAULT_TIMEOUT_MS,
) {
  const normalizedOrigin = normalizeOrigin(origin);
  try {
    const res = await readonlyGet(fetchImpl, `${normalizedOrigin}/`, {
      timeoutMs,
    });
    const sha = res.headers?.get("x-drts-candidate-sha")?.trim() || null;
    const validFullSha = Boolean(sha && FULL_SHA_REGEX.test(sha));
    return {
      status: res.status,
      sha,
      validFullSha,
      error: null,
    };
  } catch (err) {
    return {
      status: null,
      sha: null,
      validFullSha: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function verifyLoginInitiation(
  fetchImpl,
  entry,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sensitiveSink = new Set(),
) {
  const origin = normalizeOrigin(entry.origin);
  const expectedRedirectUri = `${origin}${CALLBACK_PATH}`;
  const checks = {};
  const errors = [];

  let res;
  try {
    res = await readonlyGet(fetchImpl, `${origin}${LOGIN_INIT_PATH}`, {
      timeoutMs,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      passed: false,
      checks: { requestSucceeded: false },
      errors: [`${entry.key}: login GET failed (${message})`],
      loginSha: null,
      redacted: {
        status: null,
        cacheControl: null,
        locationOrigin: null,
        locationPathname: null,
        responseType: null,
        scopeTokens: [],
        codeChallengeMethod: null,
        redirectUri: null,
        clientIdPresent: false,
        codeChallengePresent: false,
        noncePresent: false,
        statePresent: false,
        stateCookie: {
          present: false,
          name: EXPECTED_STATE_COOKIE_NAME,
          httpOnly: false,
          secure: false,
          sameSite: null,
          path: null,
        },
        sessionCookieIssued: false,
      },
      internal: {
        authorizationUrl: null,
        stateCookiePair: null,
        rawState: null,
      },
    };
  }

  const loginSha = res.headers?.get("x-drts-candidate-sha")?.trim() || null;
  const cacheControl = res.headers?.get("cache-control")?.trim() || null;
  const locationHeader = res.headers?.get("location")?.trim() || null;
  const cookies = extractSetCookies(res.headers);
  const stateCookie = cookies.find(
    (c) => c.name === EXPECTED_STATE_COOKIE_NAME,
  );
  const sessionCookieIssued = hasSessionCookie(res.headers);

  if (stateCookie?.value) {
    registerSensitive(sensitiveSink, stateCookie.value);
  }
  for (const cookie of cookies) {
    if (cookie.value) {
      registerSensitive(sensitiveSink, cookie.value);
    }
  }

  checks.redirectStatus = res.status === 302 || res.status === 307;
  if (!checks.redirectStatus) {
    errors.push(
      `${entry.key}: expected HTTP 302/307 from login initiation, received ${res.status}`,
    );
  }

  checks.cacheControlNoStore = Boolean(
    cacheControl && /\bno-store\b/i.test(cacheControl),
  );
  if (!checks.cacheControlNoStore) {
    errors.push(
      `${entry.key}: expected Cache-Control to include no-store, received ${cacheControl ?? "none"}`,
    );
  }

  const stateCookiePresent = Boolean(
    stateCookie && stateCookie.value.length > 0,
  );
  const stateCookieHttpOnly = Boolean(stateCookie?.attributes?.httponly);
  const stateCookieSecure = Boolean(stateCookie?.attributes?.secure);
  checks.stateCookiePresent = stateCookiePresent;
  checks.stateCookieHttpOnly = stateCookieHttpOnly;
  checks.stateCookieSecure = stateCookieSecure;
  checks.noSessionCookieOnLogin = !sessionCookieIssued;

  if (!stateCookiePresent) {
    errors.push(
      `${entry.key}: missing ${EXPECTED_STATE_COOKIE_NAME} cookie on login initiation`,
    );
  } else {
    if (!stateCookieHttpOnly) {
      errors.push(
        `${entry.key}: ${EXPECTED_STATE_COOKIE_NAME} cookie missing HttpOnly`,
      );
    }
    if (!stateCookieSecure) {
      errors.push(
        `${entry.key}: ${EXPECTED_STATE_COOKIE_NAME} cookie missing Secure`,
      );
    }
  }
  if (sessionCookieIssued) {
    errors.push(
      `${entry.key}: unexpected session cookie issued during login initiation`,
    );
  }

  let parsedLocation = null;
  if (locationHeader) {
    try {
      // Relative locations are intentionally rejected as not matching accounts.google.com.
      parsedLocation = new URL(locationHeader);
    } catch {
      parsedLocation = null;
    }
  }

  const isGoogleHttps = Boolean(
    parsedLocation &&
    parsedLocation.protocol === "https:" &&
    parsedLocation.hostname === EXPECTED_GOOGLE_HOST,
  );
  checks.locationIsGoogleAccounts = isGoogleHttps;
  if (!locationHeader) {
    errors.push(`${entry.key}: missing Location header on login initiation`);
  } else if (!isGoogleHttps) {
    errors.push(
      `${entry.key}: Location must use https://${EXPECTED_GOOGLE_HOST}, got ${parsedLocation ? `${parsedLocation.protocol}//${parsedLocation.host}` : "invalid-or-relative-url"}`,
    );
  }

  const sp = parsedLocation?.searchParams ?? null;
  const responseType = sp?.get("response_type") ?? null;
  const rawScope = sp?.get("scope") ?? "";
  const scopeTokens = rawScope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const codeChallengeMethod = sp?.get("code_challenge_method") ?? null;
  const codeChallenge = sp?.get("code_challenge")?.trim() ?? "";
  const nonce = sp?.get("nonce")?.trim() ?? "";
  const state = sp?.get("state")?.trim() ?? "";
  const redirectUri = sp?.get("redirect_uri") ?? null;
  const clientId = sp?.get("client_id")?.trim() ?? "";

  registerSensitive(sensitiveSink, codeChallenge);
  registerSensitive(sensitiveSink, nonce);
  registerSensitive(sensitiveSink, state);
  registerSensitive(sensitiveSink, clientId);

  checks.responseTypeCode = responseType === "code";
  if (!checks.responseTypeCode) {
    errors.push(
      `${entry.key}: expected response_type=code, got ${responseType ?? "missing"}`,
    );
  }

  const missingScopes = REQUIRED_SCOPES.filter((s) => !scopeTokens.includes(s));
  checks.scopeValid = missingScopes.length === 0;
  if (!checks.scopeValid) {
    errors.push(
      `${entry.key}: scope missing required token(s): ${missingScopes.join(", ")}`,
    );
  }

  checks.codeChallengeMethodS256 = codeChallengeMethod === "S256";
  if (!checks.codeChallengeMethodS256) {
    errors.push(
      `${entry.key}: expected code_challenge_method=S256, got ${codeChallengeMethod ?? "missing"}`,
    );
  }

  checks.codeChallengePresent = CODE_CHALLENGE_REGEX.test(codeChallenge);
  if (!checks.codeChallengePresent) {
    errors.push(`${entry.key}: missing or malformed PKCE code_challenge`);
  }

  checks.noncePresent = nonce.length >= 16;
  if (!checks.noncePresent) {
    errors.push(`${entry.key}: missing or short OIDC nonce`);
  }

  checks.statePresent = state.length >= 16;
  if (!checks.statePresent) {
    errors.push(`${entry.key}: missing or short OIDC state`);
  }

  checks.redirectUriExactMatch = redirectUri === expectedRedirectUri;
  if (!checks.redirectUriExactMatch) {
    errors.push(
      `${entry.key}: redirect_uri mismatch (expected ${expectedRedirectUri}, got ${redirectUri ?? "missing"})`,
    );
  }

  checks.clientIdPresent = clientId.length > 0;
  if (!checks.clientIdPresent) {
    errors.push(`${entry.key}: missing client_id`);
  }

  const passed = Object.values(checks).every(Boolean) && errors.length === 0;

  return {
    passed,
    checks,
    errors,
    loginSha,
    redacted: {
      status: res.status,
      cacheControl,
      locationOrigin: parsedLocation ? parsedLocation.origin : null,
      locationPathname: parsedLocation ? parsedLocation.pathname : null,
      responseType,
      scopeTokens,
      codeChallengeMethod,
      redirectUri,
      clientIdPresent: checks.clientIdPresent,
      codeChallengePresent: checks.codeChallengePresent,
      noncePresent: checks.noncePresent,
      statePresent: checks.statePresent,
      stateCookie: {
        present: stateCookiePresent,
        name: EXPECTED_STATE_COOKIE_NAME,
        httpOnly: stateCookieHttpOnly,
        secure: stateCookieSecure,
        sameSite:
          typeof stateCookie?.attributes?.samesite === "string"
            ? stateCookie.attributes.samesite
            : null,
        path:
          typeof stateCookie?.attributes?.path === "string"
            ? stateCookie.attributes.path
            : null,
      },
      sessionCookieIssued,
    },
    internal: {
      authorizationUrl: isGoogleHttps ? parsedLocation.toString() : null,
      stateCookiePair: stateCookiePresent ? stateCookie.rawPair : null,
      rawState: state || null,
    },
  };
}

export async function verifyCallbackNegatives(
  fetchImpl,
  entry,
  loginInternal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sensitiveSink = new Set(),
) {
  const origin = normalizeOrigin(entry.origin);
  const expectedMismatchPath = entry.expectedMismatchPath;
  const errors = [];

  const probeCode = `probe-code-${randomHex(12)}`;
  const probeState = `probe-state-${randomHex(12)}`;
  let mismatchState = `mismatch-state-${randomHex(12)}`;
  while (mismatchState === loginInternal?.rawState) {
    mismatchState = `mismatch-state-${randomHex(12)}`;
  }

  registerSensitive(sensitiveSink, probeCode);
  registerSensitive(sensitiveSink, probeState);
  registerSensitive(sensitiveSink, mismatchState);

  // Case 1: missing code
  const missingCodeResult = {
    status: null,
    sessionCookieIssued: false,
    passed: false,
    error: null,
  };
  try {
    const res = await readonlyGet(
      fetchImpl,
      `${origin}${CALLBACK_PATH}?state=${encodeURIComponent(probeState)}`,
      { timeoutMs },
    );
    missingCodeResult.status = res.status;
    missingCodeResult.sessionCookieIssued = hasSessionCookie(res.headers);
    missingCodeResult.passed =
      res.status === 400 && !missingCodeResult.sessionCookieIssued;
    if (res.status !== 400) {
      errors.push(
        `${entry.key}: callback missing_code expected 400, got ${res.status}`,
      );
    }
    if (missingCodeResult.sessionCookieIssued) {
      errors.push(
        `${entry.key}: callback missing_code unexpectedly issued a session cookie`,
      );
    }
  } catch (err) {
    missingCodeResult.error = err instanceof Error ? err.message : String(err);
    errors.push(
      `${entry.key}: callback missing_code request failed (${missingCodeResult.error})`,
    );
  }

  // Case 2: code + state without cookie
  const missingCookieResult = {
    status: null,
    sessionCookieIssued: false,
    passed: false,
    error: null,
  };
  try {
    const res = await readonlyGet(
      fetchImpl,
      `${origin}${CALLBACK_PATH}?code=${encodeURIComponent(probeCode)}&state=${encodeURIComponent(probeState)}`,
      { timeoutMs },
    );
    missingCookieResult.status = res.status;
    missingCookieResult.sessionCookieIssued = hasSessionCookie(res.headers);
    missingCookieResult.passed =
      res.status === 400 && !missingCookieResult.sessionCookieIssued;
    if (res.status !== 400) {
      errors.push(
        `${entry.key}: callback missing_cookie expected 400, got ${res.status}`,
      );
    }
    if (missingCookieResult.sessionCookieIssued) {
      errors.push(
        `${entry.key}: callback missing_cookie unexpectedly issued a session cookie`,
      );
    }
  } catch (err) {
    missingCookieResult.error =
      err instanceof Error ? err.message : String(err);
    errors.push(
      `${entry.key}: callback missing_cookie request failed (${missingCookieResult.error})`,
    );
  }

  // Case 3: code + mismatched state with login state cookie
  const stateMismatchResult = {
    status: null,
    sessionCookieIssued: false,
    locationOrigin: null,
    locationPathname: null,
    errorParam: null,
    passed: false,
    error: null,
  };
  if (!loginInternal?.stateCookiePair) {
    stateMismatchResult.error = "missing_login_state_cookie";
    errors.push(
      `${entry.key}: callback state_mismatch skipped because login did not provide ${EXPECTED_STATE_COOKIE_NAME}`,
    );
  } else {
    try {
      const res = await readonlyGet(
        fetchImpl,
        `${origin}${CALLBACK_PATH}?code=${encodeURIComponent(probeCode)}&state=${encodeURIComponent(mismatchState)}`,
        {
          headers: { cookie: loginInternal.stateCookiePair },
          timeoutMs,
        },
      );
      stateMismatchResult.status = res.status;
      stateMismatchResult.sessionCookieIssued = hasSessionCookie(res.headers);
      const locHeader = res.headers?.get("location")?.trim() || null;
      if (locHeader) {
        try {
          const locUrl = new URL(locHeader, origin);
          stateMismatchResult.locationOrigin = locUrl.origin;
          stateMismatchResult.locationPathname = locUrl.pathname;
          stateMismatchResult.errorParam = locUrl.searchParams.get("error");
        } catch {
          stateMismatchResult.error = "invalid_redirect_location";
        }
      }

      const redirectOk = res.status === 302 || res.status === 307;
      const originOk = stateMismatchResult.locationOrigin === origin;
      const pathOk =
        stateMismatchResult.locationPathname === expectedMismatchPath;
      const errorParamOk =
        stateMismatchResult.errorParam === "AUTH_STATE_MISMATCH";

      stateMismatchResult.passed =
        redirectOk &&
        originOk &&
        pathOk &&
        errorParamOk &&
        !stateMismatchResult.sessionCookieIssued;

      if (!redirectOk) {
        errors.push(
          `${entry.key}: callback state_mismatch expected 302/307, got ${res.status}`,
        );
      }
      if (!originOk) {
        errors.push(
          `${entry.key}: callback state_mismatch expected origin ${origin}, got ${stateMismatchResult.locationOrigin ?? "missing"}`,
        );
      }
      if (!pathOk) {
        errors.push(
          `${entry.key}: callback state_mismatch expected path ${expectedMismatchPath}, got ${stateMismatchResult.locationPathname ?? "missing"}`,
        );
      }
      if (!errorParamOk) {
        errors.push(
          `${entry.key}: callback state_mismatch expected error=AUTH_STATE_MISMATCH, got ${stateMismatchResult.errorParam ?? "missing"}`,
        );
      }
      if (stateMismatchResult.sessionCookieIssued) {
        errors.push(
          `${entry.key}: callback state_mismatch unexpectedly issued a session cookie`,
        );
      }
    } catch (err) {
      stateMismatchResult.error =
        err instanceof Error ? err.message : String(err);
      errors.push(
        `${entry.key}: callback state_mismatch request failed (${stateMismatchResult.error})`,
      );
    }
  }

  return {
    passed:
      missingCodeResult.passed &&
      missingCookieResult.passed &&
      stateMismatchResult.passed &&
      errors.length === 0,
    errors,
    missingCode: missingCodeResult,
    missingCookie: missingCookieResult,
    stateMismatch: stateMismatchResult,
  };
}

export function classifyGoogleAuthResponse({
  finalUrl,
  finalStatus,
  bodyText = "",
  expectedRedirectUri = null,
}) {
  let parsedUrl = null;
  try {
    parsedUrl = finalUrl instanceof URL ? finalUrl : new URL(String(finalUrl));
  } catch {
    return {
      verdict: "indeterminate",
      reason: "invalid_final_url",
      rejectedRedirectUri: null,
      passed: false,
    };
  }

  const boundedBody =
    typeof bodyText === "string"
      ? bodyText.slice(0, MAX_GOOGLE_BODY_BYTES)
      : "";
  const urlSearch = parsedUrl.search || "";
  const urlErrorParam = parsedUrl.searchParams.get("error") || "";

  if (
    /redirect_uri_mismatch/i.test(urlSearch) ||
    /redirect_uri_mismatch/i.test(boundedBody)
  ) {
    return {
      verdict: "rejected",
      reason: "redirect_uri_mismatch",
      rejectedRedirectUri: expectedRedirectUri,
      passed: false,
    };
  }

  if (
    /invalid_client/i.test(urlSearch) ||
    /invalid_client/i.test(boundedBody)
  ) {
    return {
      verdict: "rejected",
      reason: "invalid_client",
      rejectedRedirectUri: null,
      passed: false,
    };
  }

  if (finalStatus >= 400 || ERROR_PATH_REGEX.test(parsedUrl.pathname)) {
    const errorMatch =
      urlErrorParam.match(OAUTH_ERROR_MARKER_REGEX) ||
      boundedBody.match(OAUTH_ERROR_MARKER_REGEX);
    if (errorMatch) {
      return {
        verdict: "rejected",
        reason: errorMatch[1].toLowerCase().replace(/\s+/g, "_"),
        rejectedRedirectUri: null,
        passed: false,
      };
    }
  }

  if (finalStatus !== 200) {
    return {
      verdict: "indeterminate",
      reason: `unexpected_http_status_${finalStatus}`,
      rejectedRedirectUri: null,
      passed: false,
    };
  }

  if (
    CHALLENGE_MARKER_REGEX.test(parsedUrl.pathname) ||
    CHALLENGE_MARKER_REGEX.test(boundedBody)
  ) {
    return {
      verdict: "indeterminate",
      reason: "challenge_or_interstitial",
      rejectedRedirectUri: null,
      passed: false,
    };
  }

  if (
    parsedUrl.hostname === EXPECTED_GOOGLE_HOST &&
    SIGN_IN_PATH_REGEX.test(parsedUrl.pathname) &&
    (SIGN_IN_TITLE_REGEX.test(boundedBody) ||
      SIGN_IN_BODY_REGEX.test(boundedBody) ||
      /flowName=GeneralOAuthFlow/i.test(urlSearch))
  ) {
    return {
      verdict: "accepted",
      reason: "google_signin_page_reached",
      rejectedRedirectUri: null,
      passed: true,
    };
  }

  return {
    verdict: "indeterminate",
    reason: "unrecognized_google_response",
    rejectedRedirectUri: null,
    passed: false,
  };
}

export async function verifyGoogleAuthorizationEndpoint(
  fetchImpl,
  authorizationUrl,
  expectedRedirectUri,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxHops = DEFAULT_MAX_GOOGLE_HOPS,
    sensitiveSink = new Set(),
  } = {},
) {
  let currentUrl = authorizationUrl;
  let parsedStart = null;
  if (typeof currentUrl === "string" && currentUrl.length > 0) {
    try {
      parsedStart = new URL(currentUrl);
    } catch {
      parsedStart = null;
    }
  }

  if (
    !parsedStart ||
    parsedStart.protocol !== "https:" ||
    parsedStart.hostname !== EXPECTED_GOOGLE_HOST
  ) {
    return {
      skipped: true,
      verdict: "indeterminate",
      reason: "login_check_failed",
      rejectedRedirectUri: null,
      passed: false,
      finalStatus: null,
      finalHost: null,
      finalPathname: null,
      hops: [],
      errors: [],
    };
  }

  const hops = [];
  for (let hop = 1; hop <= maxHops; hop++) {
    const parsed = new URL(currentUrl);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== EXPECTED_GOOGLE_HOST
    ) {
      const errParam = parsed.searchParams.get("error") || "";
      if (/redirect_uri_mismatch/i.test(errParam)) {
        return {
          skipped: false,
          verdict: "rejected",
          reason: "redirect_uri_mismatch",
          rejectedRedirectUri: expectedRedirectUri,
          passed: false,
          finalStatus: null,
          finalHost: parsed.hostname,
          finalPathname: parsed.pathname,
          hops,
          errors: [
            `google authorization rejected redirect_uri (${expectedRedirectUri})`,
          ],
        };
      }
      if (/invalid_client/i.test(errParam)) {
        return {
          skipped: false,
          verdict: "rejected",
          reason: "invalid_client",
          rejectedRedirectUri: null,
          passed: false,
          finalStatus: null,
          finalHost: parsed.hostname,
          finalPathname: parsed.pathname,
          hops,
          errors: ["google authorization rejected client (invalid_client)"],
        };
      }
      return {
        skipped: false,
        verdict: "indeterminate",
        reason: "redirect_left_accounts_google_com",
        rejectedRedirectUri: null,
        passed: false,
        finalStatus: null,
        finalHost: parsed.hostname,
        finalPathname: parsed.pathname,
        hops,
        errors: [
          `google authorization redirected outside ${EXPECTED_GOOGLE_HOST} (${parsed.hostname})`,
        ],
      };
    }

    let res;
    try {
      res = await readonlyGet(fetchImpl, currentUrl, {
        headers: { "Accept-Language": "en-US,en;q=0.9" },
        timeoutMs,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        skipped: false,
        verdict: "indeterminate",
        reason: "google_request_failed",
        rejectedRedirectUri: null,
        passed: false,
        finalStatus: null,
        finalHost: parsed.hostname,
        finalPathname: parsed.pathname,
        hops,
        errors: [`google authorization GET failed (${message})`],
      };
    }

    const cookies = extractSetCookies(res.headers);
    for (const c of cookies) {
      registerSensitive(sensitiveSink, c.value);
    }

    const locationHeader = res.headers?.get("location")?.trim() || null;
    if (res.status >= 300 && res.status < 400 && locationHeader) {
      let nextUrl;
      try {
        nextUrl = new URL(locationHeader, currentUrl);
      } catch {
        hops.push({
          hop,
          status: res.status,
          host: parsed.hostname,
          pathname: parsed.pathname,
          nextHost: null,
          nextPathname: null,
        });
        return {
          skipped: false,
          verdict: "indeterminate",
          reason: "invalid_google_redirect_location",
          rejectedRedirectUri: null,
          passed: false,
          finalStatus: res.status,
          finalHost: parsed.hostname,
          finalPathname: parsed.pathname,
          hops,
          errors: ["google authorization returned an invalid redirect URL"],
        };
      }

      registerSensitive(sensitiveSink, nextUrl.searchParams.get("state") || "");
      registerSensitive(sensitiveSink, nextUrl.searchParams.get("nonce") || "");
      registerSensitive(
        sensitiveSink,
        nextUrl.searchParams.get("code_challenge") || "",
      );
      registerSensitive(sensitiveSink, nextUrl.searchParams.get("code") || "");
      registerSensitive(sensitiveSink, nextUrl.searchParams.get("dsh") || "");

      hops.push({
        hop,
        status: res.status,
        host: parsed.hostname,
        pathname: parsed.pathname,
        nextHost: nextUrl.hostname,
        nextPathname: nextUrl.pathname,
      });

      if (
        nextUrl.protocol !== "https:" ||
        nextUrl.hostname !== EXPECTED_GOOGLE_HOST
      ) {
        const errParam = nextUrl.searchParams.get("error") || "";
        if (/redirect_uri_mismatch/i.test(errParam)) {
          return {
            skipped: false,
            verdict: "rejected",
            reason: "redirect_uri_mismatch",
            rejectedRedirectUri: expectedRedirectUri,
            passed: false,
            finalStatus: res.status,
            finalHost: nextUrl.hostname,
            finalPathname: nextUrl.pathname,
            hops,
            errors: [
              `google authorization rejected redirect_uri (${expectedRedirectUri})`,
            ],
          };
        }
        if (/invalid_client/i.test(errParam)) {
          return {
            skipped: false,
            verdict: "rejected",
            reason: "invalid_client",
            rejectedRedirectUri: null,
            passed: false,
            finalStatus: res.status,
            finalHost: nextUrl.hostname,
            finalPathname: nextUrl.pathname,
            hops,
            errors: ["google authorization rejected client (invalid_client)"],
          };
        }
        return {
          skipped: false,
          verdict: "indeterminate",
          reason: "redirect_left_accounts_google_com",
          rejectedRedirectUri: null,
          passed: false,
          finalStatus: res.status,
          finalHost: nextUrl.hostname,
          finalPathname: nextUrl.pathname,
          hops,
          errors: [
            `google authorization redirected outside ${EXPECTED_GOOGLE_HOST} (${nextUrl.hostname})`,
          ],
        };
      }

      currentUrl = nextUrl.toString();
      continue;
    }

    hops.push({
      hop,
      status: res.status,
      host: parsed.hostname,
      pathname: parsed.pathname,
      nextHost: null,
      nextPathname: null,
    });

    const bodyText = (await res.text().catch(() => "")).slice(
      0,
      MAX_GOOGLE_BODY_BYTES,
    );
    const classification = classifyGoogleAuthResponse({
      finalUrl: parsed,
      finalStatus: res.status,
      bodyText,
      expectedRedirectUri,
    });

    const errors = [];
    if (!classification.passed) {
      errors.push(
        `google authorization verdict=${classification.verdict} reason=${classification.reason}${classification.rejectedRedirectUri ? ` redirect_uri=${classification.rejectedRedirectUri}` : ""}`,
      );
    }

    return {
      skipped: false,
      ...classification,
      finalStatus: res.status,
      finalHost: parsed.hostname,
      finalPathname: parsed.pathname,
      hops,
      errors,
    };
  }

  return {
    skipped: false,
    verdict: "indeterminate",
    reason: "max_redirect_hops_exceeded",
    rejectedRedirectUri: null,
    passed: false,
    finalStatus: null,
    finalHost: EXPECTED_GOOGLE_HOST,
    finalPathname: null,
    hops,
    errors: [`google authorization exceeded max redirect hops (${maxHops})`],
  };
}

export function assertNoSensitiveValuesLeaked(text, sensitiveValues) {
  const haystack = typeof text === "string" ? text : String(text ?? "");
  for (const raw of sensitiveValues) {
    if (!raw || typeof raw !== "string" || raw.length < 8) continue;
    if (haystack.includes(raw)) {
      throw new Error("Sensitive value leakage detected in verifier output");
    }
    const encoded = encodeURIComponent(raw);
    if (encoded !== raw && haystack.includes(encoded)) {
      throw new Error(
        "URL-encoded sensitive value leakage detected in verifier output",
      );
    }
  }
  if (
    /(drts_tenant_oidc_state|drts_tenant_session)=[^\s"'`;,]+/.test(haystack)
  ) {
    throw new Error("Raw cookie value leakage detected in verifier output");
  }
}

export async function verifyTenantGoogleLoginEntries({
  tenantOrigin = DEFAULT_TENANT_ORIGIN,
  enterpriseOrigin = DEFAULT_ENTERPRISE_ORIGIN,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxGoogleHops = DEFAULT_MAX_GOOGLE_HOPS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const startedAt = new Date().toISOString();
  const sensitiveSink = new Set();
  const entriesConfig = [
    {
      key: "tenant",
      origin: normalizeOrigin(tenantOrigin),
      expectedMismatchPath: "/login",
    },
    {
      key: "enterprise",
      origin: normalizeOrigin(enterpriseOrigin),
      expectedMismatchPath: "/auth-required",
    },
  ];

  // Phase 0: Read before x-drts-candidate-sha for both entries
  const beforeShas = {};
  for (const entry of entriesConfig) {
    beforeShas[entry.key] = await readCandidateSha(
      fetchImpl,
      entry.origin,
      timeoutMs,
    );
  }

  // Phases 1-3: Verify login initiation, callback negatives, and Google auth endpoint
  const entries = {};
  const allErrors = [];
  for (const entry of entriesConfig) {
    const login = await verifyLoginInitiation(
      fetchImpl,
      entry,
      timeoutMs,
      sensitiveSink,
    );
    const callbackNegatives = await verifyCallbackNegatives(
      fetchImpl,
      entry,
      login.internal,
      timeoutMs,
      sensitiveSink,
    );
    const googleAuthorization = login.passed
      ? await verifyGoogleAuthorizationEndpoint(
          fetchImpl,
          login.internal.authorizationUrl,
          `${entry.origin}${CALLBACK_PATH}`,
          {
            timeoutMs,
            maxHops: maxGoogleHops,
            sensitiveSink,
          },
        )
      : {
          skipped: true,
          verdict: "indeterminate",
          reason: "login_check_failed",
          rejectedRedirectUri: null,
          passed: false,
          finalStatus: null,
          finalHost: null,
          finalPathname: null,
          hops: [],
          errors: [],
        };

    const entryErrors = [
      ...login.errors,
      ...callbackNegatives.errors,
      ...googleAuthorization.errors,
    ];
    allErrors.push(...entryErrors);

    entries[entry.key] = {
      key: entry.key,
      origin: entry.origin,
      expectedRedirectUri: `${entry.origin}${CALLBACK_PATH}`,
      expectedMismatchPath: entry.expectedMismatchPath,
      passed:
        login.passed && callbackNegatives.passed && googleAuthorization.passed,
      beforeSha: beforeShas[entry.key].sha,
      loginSha: login.loginSha,
      afterSha: null,
      login: {
        passed: login.passed,
        checks: login.checks,
        errors: login.errors,
        ...login.redacted,
      },
      callbackNegatives,
      googleAuthorization,
    };
  }

  // Phase 4: Read after x-drts-candidate-sha for both entries
  const afterShas = {};
  for (const entry of entriesConfig) {
    afterShas[entry.key] = await readCandidateSha(
      fetchImpl,
      entry.origin,
      timeoutMs,
    );
    entries[entry.key].afterSha = afterShas[entry.key].sha;
  }

  // Verify full SHA presence and consistency across before/after/login for both entries
  const observedShas = [];
  for (const entry of entriesConfig) {
    observedShas.push(
      beforeShas[entry.key].sha,
      afterShas[entry.key].sha,
      entries[entry.key].loginSha,
    );
  }
  const nonNullShas = observedShas.filter(
    (s) => typeof s === "string" && s.length > 0,
  );
  const distinctShas = [...new Set(nonNullShas)];
  const allFullSha =
    beforeShas.tenant.validFullSha &&
    beforeShas.enterprise.validFullSha &&
    afterShas.tenant.validFullSha &&
    afterShas.enterprise.validFullSha &&
    (entries.tenant.loginSha === null ||
      FULL_SHA_REGEX.test(entries.tenant.loginSha)) &&
    (entries.enterprise.loginSha === null ||
      FULL_SHA_REGEX.test(entries.enterprise.loginSha));

  const shaDriftDetected = distinctShas.length > 1;
  const shaConsistent = allFullSha && distinctShas.length === 1;
  const verifiedSha = shaConsistent ? distinctShas[0] : null;

  if (shaDriftDetected) {
    allErrors.push(
      `deployment x-drts-candidate-sha drifted during run (${distinctShas.join(" != ")}); run invalidated`,
    );
  } else if (!allFullSha) {
    allErrors.push(
      "deployment x-drts-candidate-sha missing or not a valid full 40-hex SHA on one or more responses",
    );
  }

  const finishedAt = new Date().toISOString();
  const report = {
    tool: "verify-tenant-google-login-entry",
    startedAt,
    finishedAt,
    readOnly: true,
    ok:
      shaConsistent &&
      entries.tenant.passed &&
      entries.enterprise.passed &&
      allErrors.length === 0,
    deploymentSha: {
      verifiedSha,
      consistent: shaConsistent,
      invalidatedDueToShaDrift: shaDriftDetected,
      before: {
        tenant: beforeShas.tenant,
        enterprise: beforeShas.enterprise,
      },
      after: {
        tenant: afterShas.tenant,
        enterprise: afterShas.enterprise,
      },
    },
    entries,
    errors: allErrors,
    redaction: {
      sensitiveValuesChecked: sensitiveSink.size,
      rawSecretsIncluded: false,
    },
  };

  assertNoSensitiveValuesLeaked(JSON.stringify(report), sensitiveSink);
  return { report, sensitiveValues: sensitiveSink };
}

export function formatTextReport(report) {
  const lines = [
    "DRTS Tenant & Enterprise Google Login Entry Read-Only Verification",
    `Started:  ${report.startedAt}`,
    `Finished: ${report.finishedAt}`,
    `SHA:      ${report.deploymentSha.verifiedSha ?? "INCONSISTENT_OR_MISSING"} (consistent=${report.deploymentSha.consistent}, drift=${report.deploymentSha.invalidatedDueToShaDrift})`,
    `Overall:  ${report.ok ? "PASS" : "FAIL"}`,
  ];

  for (const key of ["tenant", "enterprise"]) {
    const e = report.entries[key];
    lines.push(
      "",
      `[${key}] ${e.origin}`,
      `  login:    ${e.login.passed ? "PASS" : "FAIL"} status=${e.login.status} location=${e.login.locationOrigin ?? "none"}${e.login.locationPathname ?? ""} method=${e.login.codeChallengeMethod ?? "none"} redirect_uri=${e.login.redirectUri ?? "none"} cookieHttpOnly=${e.login.stateCookie.httpOnly} cookieSecure=${e.login.stateCookie.secure} cacheControl=${e.login.cacheControl ?? "none"}`,
      `  callback: ${e.callbackNegatives.passed ? "PASS" : "FAIL"} missing_code=${e.callbackNegatives.missingCode.status} missing_cookie=${e.callbackNegatives.missingCookie.status} state_mismatch=${e.callbackNegatives.stateMismatch.status}->${e.callbackNegatives.stateMismatch.locationPathname ?? "none"}?error=${e.callbackNegatives.stateMismatch.errorParam ?? "none"}`,
      `  google:   verdict=${e.googleAuthorization.verdict} reason=${e.googleAuthorization.reason} finalStatus=${e.googleAuthorization.finalStatus ?? "none"} hops=${e.googleAuthorization.hops.length}${e.googleAuthorization.rejectedRedirectUri ? ` rejectedRedirectUri=${e.googleAuthorization.rejectedRedirectUri}` : ""}`,
    );
  }

  if (report.errors.length > 0) {
    lines.push("", "Errors:");
    for (const err of report.errors) {
      lines.push(`  - ${err}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function loadRuntimeBeforeOrigins(filePath) {
  const raw = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  const tenantOrigin = parsed?.tenant?.origin;
  const enterpriseOrigin = parsed?.enterprise?.origin;
  if (!tenantOrigin || !enterpriseOrigin) {
    throw new Error(
      `runtime-before file ${filePath} must contain tenant.origin and enterprise.origin`,
    );
  }
  return { tenantOrigin, enterpriseOrigin };
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    fetchImpl = globalThis.fetch,
    env = process.env,
    stdout = (text) => process.stdout.write(text),
    stderr = (text) => process.stderr.write(text),
  } = {},
) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        "tenant-origin": { type: "string" },
        "enterprise-origin": { type: "string" },
        "runtime-before": { type: "string" },
        timeout: { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
        "max-google-hops": {
          type: "string",
          default: String(DEFAULT_MAX_GOOGLE_HOPS),
        },
        json: { type: "boolean", default: false },
        out: { type: "string" },
      },
      allowPositionals: false,
    }));
  } catch (err) {
    stderr(
      `Argument error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 2;
  }

  let fileOrigins = null;
  if (values["runtime-before"]) {
    try {
      fileOrigins = loadRuntimeBeforeOrigins(values["runtime-before"]);
    } catch (err) {
      stderr(
        `Failed to read --runtime-before: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 2;
    }
  }

  const tenantOrigin =
    values["tenant-origin"] ||
    fileOrigins?.tenantOrigin ||
    env.TENANT_ORIGIN ||
    env.DEV_TENANT_CONSOLE_ORIGIN ||
    DEFAULT_TENANT_ORIGIN;
  const enterpriseOrigin =
    values["enterprise-origin"] ||
    fileOrigins?.enterpriseOrigin ||
    env.ENTERPRISE_ORIGIN ||
    env.DEV_ENTERPRISE_DISPATCH_ORIGIN ||
    DEFAULT_ENTERPRISE_ORIGIN;
  const timeoutMs = Number.parseInt(values.timeout, 10);
  const maxGoogleHops = Number.parseInt(values["max-google-hops"], 10);

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    stderr("Argument error: --timeout must be a positive integer\n");
    return 2;
  }
  if (!Number.isFinite(maxGoogleHops) || maxGoogleHops <= 0) {
    stderr("Argument error: --max-google-hops must be a positive integer\n");
    return 2;
  }

  const { report, sensitiveValues } = await verifyTenantGoogleLoginEntries({
    tenantOrigin,
    enterpriseOrigin,
    timeoutMs,
    maxGoogleHops,
    fetchImpl,
  });

  const jsonOutput = `${JSON.stringify(report, null, 2)}\n`;
  assertNoSensitiveValuesLeaked(jsonOutput, sensitiveValues);

  if (values.out) {
    mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    writeFileSync(values.out, jsonOutput, "utf8");
  }

  const rendered = values.json ? jsonOutput : formatTextReport(report);
  assertNoSensitiveValuesLeaked(rendered, sensitiveValues);
  stdout(rendered);

  return report.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(
        `Verification failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
