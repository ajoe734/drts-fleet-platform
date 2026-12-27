import { NextRequest, NextResponse } from "next/server";
import {
  BANK_CONSOLE_ROLE_COOKIE,
  BANK_CONSOLE_SESSION_COOKIE,
} from "./lib/session";

import {
  TENANT_SESSION_COOKIE_NAME,
  TENANT_CSRF_COOKIE_NAME,
  TENANT_OIDC_STATE_COOKIE_NAME,
} from "@drts/tenant-auth/constants";

const MANAGED_AUTH_PATHS = new Set([
  "/api/auth/tenant/login",
  "/api/auth/tenant/callback",
  "/api/auth/callback",
  "/api/auth/session",
  "/api/auth/logout",
  "/api/auth/logout-all",
]);

const LOGIN_PATH = "/login";
const LOGIN_API_PATH = "/api/auth/login";
const SIGNED_OUT_COOKIE = "drts_bank_console_signed_out";

const signedOutCookieOptions = {
  path: "/",
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
};

function withNoStore(response: NextResponse) {
  response.headers.set("Cache-Control", "no-store, max-age=0");
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Expires", "0");
  return response;
}

function setSignedOut(response: NextResponse) {
  response.cookies.set(SIGNED_OUT_COOKIE, "1", signedOutCookieOptions);
  response.cookies.set(BANK_CONSOLE_ROLE_COOKIE, "", {
    ...signedOutCookieOptions,
    expires: new Date(0),
    maxAge: 0,
  });
  response.cookies.set(BANK_CONSOLE_SESSION_COOKIE, "", {
    ...signedOutCookieOptions,
    expires: new Date(0),
    maxAge: 0,
  });
  // Local sign-out also removes managed tenant authority. Durable revocation
  // remains the existing CSRF-protected POST logout caller in the account UI.
  for (const name of [
    TENANT_SESSION_COOKIE_NAME,
    TENANT_CSRF_COOKIE_NAME,
    TENANT_OIDC_STATE_COOKIE_NAME,
  ]) {
    response.cookies.set(name, "", {
      ...signedOutCookieOptions,
      // Match tenant-auth/session:getOidcStateCookieOptions. Cookie deletion
      // must use the original path even when sign-out is a page navigation.
      path: name === TENANT_OIDC_STATE_COOKIE_NAME ? "/api/auth" : "/",
      httpOnly: name !== TENANT_CSRF_COOKIE_NAME,
      expires: new Date(0),
      maxAge: 0,
    });
  }
  return withNoStore(response);
}

function isPrefetchRequest(request: NextRequest) {
  const purpose = request.headers.get("purpose")?.toLowerCase();
  const secPurpose = request.headers.get("sec-purpose")?.toLowerCase();
  const fetchDestination = request.headers.get("sec-fetch-dest")?.toLowerCase();

  // Next strips internal flight headers before proxy execution in production,
  // while the browser's fetch destination survives and still distinguishes
  // background RSC work from a document navigation.
  return (
    fetchDestination === "empty" ||
    request.headers.get("rsc") === "1" ||
    request.headers.get("next-router-prefetch") === "1" ||
    purpose === "prefetch" ||
    secPurpose === "prefetch"
  );
}

function redirectToSignedOutLogin(
  request: NextRequest,
  { persistCookie = true }: { persistCookie?: boolean } = {},
) {
  const redirectUrl = request.nextUrl.clone();
  redirectUrl.pathname = LOGIN_PATH;
  redirectUrl.search = "";

  const bank = request.nextUrl.searchParams.get("bank");
  const locale = request.nextUrl.searchParams.get("locale");

  if (bank) {
    redirectUrl.searchParams.set("bank", bank);
  }
  if (locale) {
    redirectUrl.searchParams.set("locale", locale);
  }
  redirectUrl.searchParams.set("signedOut", "1");

  const response = NextResponse.redirect(redirectUrl);
  return persistCookie ? setSignedOut(response) : withNoStore(response);
}

export function proxy(request: NextRequest) {
  const { nextUrl } = request;
  const isLoginPath = nextUrl.pathname === LOGIN_PATH;
  const isLoginApiRequest =
    nextUrl.pathname === LOGIN_API_PATH && request.method === "POST";
  const isSignedOutRequest = nextUrl.searchParams.get("signedOut") === "1";
  const isPrefetch = isPrefetchRequest(request);
  const isSignedOutCookie =
    request.cookies.get(SIGNED_OUT_COOKIE)?.value === "1";

  const hasSessionCookie =
    Boolean(request.cookies.get(BANK_CONSOLE_SESSION_COOKIE)?.value) ||
    Boolean(request.cookies.get(BANK_CONSOLE_ROLE_COOKIE)?.value) ||
    Boolean(request.cookies.get(TENANT_SESSION_COOKIE_NAME)?.value);

  // A signed-out browser must still be able to submit the login form. The
  // handler clears the signed-out marker and issues the new session cookies.
  // Routing only: the managed handlers / users BFF verify authority themselves.
  // A display signed-out marker must never intercept their state/CSRF boundary.
  if (isLoginApiRequest || MANAGED_AUTH_PATHS.has(nextUrl.pathname)) {
    return withNoStore(NextResponse.next());
  }

  if (isSignedOutRequest) {
    if (isLoginPath) {
      if (isPrefetch) {
        return withNoStore(NextResponse.next());
      }
      return setSignedOut(NextResponse.next());
    }
    return redirectToSignedOutLogin(request, { persistCookie: !isPrefetch });
  }

  if (isSignedOutCookie && !hasSessionCookie) {
    // A failed sign-in lands here with its reason in `error`. Normalizing the
    // URL would drop it and tell the person only that they signed out.
    if (isLoginPath && nextUrl.searchParams.has("error")) {
      return withNoStore(NextResponse.next());
    }
    return redirectToSignedOutLogin(request, {
      persistCookie: !isPrefetch,
    });
  }

  return withNoStore(NextResponse.next());
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

export default proxy;
