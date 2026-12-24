import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { encodeStateEnvelope } from "@drts/tenant-auth/session";
import {
  AGENCY_CSRF_COOKIE_NAME,
  AGENCY_OIDC_STATE_COOKIE_NAME,
  AGENCY_PROFILE_COOKIE_NAME,
  AGENCY_SESSION_COOKIE_NAME,
} from "@drts/agency-auth/constants";
import { verifyAgencySession } from "@drts/agency-auth/verified-agency-session.server";

import {
  GET as authGet,
  POST as authPost,
} from "@/app/api/auth/[...auth]/route";
import {
  GET as proxyGet,
  POST as proxyPost,
} from "@/app/api/agency/[...path]/route";

// BUREAU-R13 agency host BFF. Only the API HTTP boundary (global fetch) is
// mocked; the real route handlers, state envelope and cookie logic run.
const ORIGIN = "http://localhost:3012";
const API = "http://localhost:3001";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function authContext(...auth: string[]) {
  return { params: Promise.resolve({ auth }) };
}

function setCookies(response: Response): string {
  return response.headers.getSetCookie().join("\n");
}

describe("Agency auth BFF route handlers", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.BFF_STATE_SECRET = "test-bff-state-secret-32-chars-long-123456";
    process.env.DRTS_API_URL = API;
    delete process.env.DRTS_API_AUTH_AUDIENCE;
  });

  it("starts agency login against the agency realm and stores only an agency state cookie", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        data: {
          authorization_url:
            "https://accounts.google.com/o/oauth2/v2/auth?state=s1",
          state: "s1",
          state_token: "state-token-1",
        },
      }),
    );
    global.fetch = fetchMock;

    const response = await authGet(
      new NextRequest(
        `${ORIGIN}/api/auth/agency/login?redirect_uri=/trip-records`,
      ),
      authContext("agency", "login"),
    );

    expect(response.status).toBe(307);
    const requested = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(requested.pathname).toBe("/api/auth/agency/login");
    expect(requested.searchParams.get("redirect_uri")).toBe(
      `${ORIGIN}/api/auth/agency/callback`,
    );
    const cookies = setCookies(response);
    expect(cookies).toContain(`${AGENCY_OIDC_STATE_COOKIE_NAME}=`);
    expect(cookies).not.toContain("drts_tenant_");
  });

  it("binds an invitation token through POST /api/auth/agency/invitation-login", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        data: {
          authorization_url: "https://accounts.google.com/auth",
          state: "s2",
          state_token: "state-token-2",
        },
      }),
    );
    global.fetch = fetchMock;

    const response = await authGet(
      new NextRequest(`${ORIGIN}/api/auth/agency/login?token=ai_invite_token`),
      authContext("agency", "login"),
    );

    expect(response.status).toBe(307);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `${API}/api/auth/agency/invitation-login`,
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toMatchObject({
      invitationToken: "ai_invite_token",
      redirectUri: `${ORIGIN}/api/auth/agency/callback`,
    });
  });

  it("keeps the hosted localhost invitation callback on the browser origin", async () => {
    const browserOrigin = "http://localhost:3212";
    const apiOrigin = "http://127.0.0.1:3141";
    process.env.DRTS_API_URL = apiOrigin;
    const request = new NextRequest(
      `${browserOrigin}/api/auth/agency/login?token=ai_hosted_invitation`,
    );
    expect(request.nextUrl.origin).toBe(browserOrigin);
    const callbackUrl = `${browserOrigin}/api/auth/agency/callback`;
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        data: {
          authorization_url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(callbackUrl)}`,
          state: "hosted-state",
          state_token: "hosted-state-token",
        },
      }),
    );
    global.fetch = fetchMock;

    const response = await authGet(request, authContext("agency", "login"));

    expect(response.status).toBe(307);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `${apiOrigin}/api/auth/agency/invitation-login`,
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      invitationToken: "ai_hosted_invitation",
      redirectUri: callbackUrl,
    });
    const authorization = new URL(response.headers.get("location")!);
    expect(
      new URL(authorization.searchParams.get("redirect_uri")!).origin,
    ).toBe(browserOrigin);
    expect(setCookies(response)).toContain(`${AGENCY_OIDC_STATE_COOKIE_NAME}=`);
  });

  it("exposes an API rejection when a numeric-loopback browser origin normalizes to localhost", async () => {
    const browserOrigin = "http://127.0.0.1:3212";
    const apiOrigin = "http://127.0.0.1:3141";
    process.env.DRTS_API_URL = apiOrigin;
    const request = new NextRequest(
      `${browserOrigin}/api/auth/agency/login?token=ai_hosted_invitation`,
    );
    expect(request.nextUrl.origin).toBe("http://localhost:3212");
    expect(request.nextUrl.origin).not.toBe(browserOrigin);
    // Only the API HTTP boundary is stubbed. Its existing exact-origin rule
    // is inspected separately; this case verifies Next normalization and the
    // real BFF's propagation of that API denial, not a new allowlist rule.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: "AUTH_SESSION_EXCHANGE_DENIED" } }, 400),
      );
    global.fetch = fetchMock;

    const response = await authGet(request, authContext("agency", "login"));

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `${apiOrigin}/api/auth/agency/invitation-login`,
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      invitationToken: "ai_hosted_invitation",
      redirectUri: "http://localhost:3212/api/auth/agency/callback",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "AUTH_SESSION_EXCHANGE_DENIED",
    });
    expect(response.headers.get("location")).toBeNull();
    expect(setCookies(response)).not.toContain(
      `${AGENCY_OIDC_STATE_COOKIE_NAME}=`,
    );
  });

  it("fails closed when the API omits the state token", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ data: { authorization_url: "https://idp/auth" } }),
      );
    const response = await authGet(
      new NextRequest(`${ORIGIN}/api/auth/agency/login`),
      authContext("agency", "login"),
    );
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("AUTH_LOGIN_FAILED");
  });

  it("exchanges the callback with the agency endpoint and sets agency session, CSRF and profile cookies", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        data: {
          access_token: "agency-jwt",
          token_type: "Bearer",
          agency: { agency_id: "agency_1", display_name: "測試機關" },
          role_code: "agency_viewer",
          access_valid_to: "2027-01-01T00:00:00.000Z",
        },
      }),
    );
    global.fetch = fetchMock;
    const envelope = encodeStateEnvelope({
      stateToken: "state-token-3",
      state: "s3",
      returnUrl: "/reports/operations",
    });

    const response = await authGet(
      new NextRequest(
        `${ORIGIN}/api/auth/agency/callback?code=code-3&state=s3`,
        { headers: { cookie: `${AGENCY_OIDC_STATE_COOKIE_NAME}=${envelope}` } },
      ),
      authContext("agency", "callback"),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${ORIGIN}/reports/operations`,
    );
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `${API}/api/auth/agency/callback-session`,
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get("x-oidc-state-token")).toBe(
      "state-token-3",
    );
    const cookies = setCookies(response);
    expect(cookies).toContain(`${AGENCY_SESSION_COOKIE_NAME}=agency-jwt`);
    expect(cookies).toContain(`${AGENCY_CSRF_COOKIE_NAME}=`);
    expect(cookies).toContain(`${AGENCY_PROFILE_COOKIE_NAME}=`);
    expect(cookies).toMatch(new RegExp(`${AGENCY_OIDC_STATE_COOKIE_NAME}=;`));
    expect(cookies).not.toContain("drts_tenant_session");
  });

  const liveState = () =>
    encodeStateEnvelope({
      stateToken: "state-token-7",
      state: "state-7",
      returnUrl: "/trip-records",
    });
  const upstreamDown = () => Promise.reject(new Error("connect ECONNREFUSED"));

  it.each([
    {
      name: "the person cancelled at Google",
      query:
        "error=access_denied&error_description=Untrusted+text&state=state-7",
      cookie: liveState,
      expected: "AUTH_LOGIN_CANCELLED",
    },
    {
      name: "the authorization code is missing",
      query: "state=state-7",
      cookie: liveState,
      expected: "AUTH_LOGIN_FAILED",
    },
    {
      name: "the state is missing",
      query: "code=secret-code",
      cookie: liveState,
      expected: "AUTH_STATE_EXPIRED",
    },
    {
      name: "the state cookie is missing",
      query: "code=secret-code&state=state-7",
      cookie: () => null,
      expected: "AUTH_STATE_EXPIRED",
    },
    {
      name: "the state cookie is damaged",
      query: "code=secret-code&state=state-7",
      cookie: () => `${liveState()}x`,
      expected: "AUTH_STATE_EXPIRED",
    },
    {
      name: "the state cookie is older than ten minutes",
      query: "code=secret-code&state=state-7",
      cookie: () =>
        encodeStateEnvelope({
          stateToken: "state-token-7",
          state: "state-7",
          returnUrl: "/",
          issuedAt: Date.now() - 11 * 60 * 1000,
        }),
      expected: "AUTH_STATE_EXPIRED",
    },
    {
      name: "the state belongs to another sign-in",
      query: "code=secret-code&state=attacker",
      cookie: liveState,
      expected: "AUTH_STATE_MISMATCH",
    },
    {
      name: "the API cannot be reached",
      query: "code=secret-code&state=state-7",
      cookie: liveState,
      upstream: upstreamDown,
      expected: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "the API answers a gateway error without a code",
      query: "code=secret-code&state=state-7",
      cookie: liveState,
      upstream: async () => new Response("Bad Gateway", { status: 502 }),
      expected: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "the API refuses the account",
      query: "code=secret-code&state=state-7",
      cookie: liveState,
      upstream: async () =>
        jsonResponse(
          {
            error: {
              code: "AUTH_SESSION_EXCHANGE_DENIED",
              message: "Untrusted text",
            },
          },
          403,
        ),
      expected: "AUTH_SESSION_EXCHANGE_DENIED",
    },
  ])(
    "returns a failed callback to the login page: $name",
    async ({ query, cookie, upstream, expected }) => {
      const fetchMock = vi.fn(upstream ?? upstreamDown);
      global.fetch = fetchMock as unknown as typeof fetch;
      const envelope = cookie();

      const response = await authGet(
        new NextRequest(`${ORIGIN}/api/auth/agency/callback?${query}`, {
          headers: envelope
            ? { cookie: `${AGENCY_OIDC_STATE_COOKIE_NAME}=${envelope}` }
            : {},
        }),
        authContext("agency", "callback"),
      );

      expect(response.status).toBe(307);
      expect(await response.text()).toBe("");
      // Only the error code travels: no code, state or upstream wording.
      expect(response.headers.get("location")).toBe(
        `${ORIGIN}/login?error=${expected}`,
      );
      // The code is only exchanged once the state has been accepted.
      expect(fetchMock).toHaveBeenCalledTimes(upstream ? 1 : 0);
      const cookies = setCookies(response);
      expect(cookies).toMatch(new RegExp(`${AGENCY_OIDC_STATE_COOKIE_NAME}=;`));
      expect(cookies).not.toContain(AGENCY_SESSION_COOKIE_NAME);
      expect(cookies).not.toContain(AGENCY_CSRF_COOKIE_NAME);
      expect(cookies).not.toContain(AGENCY_PROFILE_COOKIE_NAME);
    },
  );

  it("redirects to login on a state mismatch without exchanging the code", async () => {
    global.fetch = vi.fn();
    const envelope = encodeStateEnvelope({
      stateToken: "state-token-4",
      state: "expected",
      returnUrl: "/",
    });
    const response = await authGet(
      new NextRequest(
        `${ORIGIN}/api/auth/agency/callback?code=c&state=attacker`,
        { headers: { cookie: `${AGENCY_OIDC_STATE_COOKIE_NAME}=${envelope}` } },
      ),
      authContext("agency", "callback"),
    );
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain(
      "/login?error=AUTH_STATE_MISMATCH",
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("verifyAgencySession rejects a tenant-realm token even when the API says active", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        data: {
          active: true,
          identity: {
            realm: "tenant",
            actor_type: "tenant_admin",
            tenant_id: "t1",
          },
        },
      }),
    );
    const verification = await verifyAgencySession("tenant-jwt", API);
    expect(verification.session).toBeNull();
  });

  it("GET /api/auth/session clears agency cookies when the API identity is not an agency", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        data: {
          active: true,
          identity: { realm: "tenant", actor_type: "tenant_admin" },
        },
      }),
    );
    const response = await authGet(
      new NextRequest(`${ORIGIN}/api/auth/session`, {
        headers: { cookie: `${AGENCY_SESSION_COOKIE_NAME}=tenant-jwt` },
      }),
      authContext("session"),
    );
    expect(response.status).toBe(401);
    expect(setCookies(response)).toMatch(
      new RegExp(`${AGENCY_SESSION_COOKIE_NAME}=;`),
    );
  });

  it("GET /api/auth/session accepts an active agency identity bound to an agency", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        data: {
          active: true,
          identity: {
            realm: "agency",
            actor_type: "agency_user",
            agency_id: "agency_1",
            roles: ["agency_viewer"],
          },
        },
      }),
    );
    const response = await authGet(
      new NextRequest(`${ORIGIN}/api/auth/session`, {
        headers: { cookie: `${AGENCY_SESSION_COOKIE_NAME}=agency-jwt` },
      }),
      authContext("session"),
    );
    expect(response.status).toBe(200);
  });

  it("logout requires the agency CSRF token and same origin", async () => {
    global.fetch = vi.fn();
    const denied = await authPost(
      new NextRequest(`${ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: `${AGENCY_SESSION_COOKIE_NAME}=agency-jwt; ${AGENCY_CSRF_COOKIE_NAME}=csrf-1`,
        },
      }),
      authContext("logout"),
    );
    expect(denied.status).toBe(403);
    expect(global.fetch).not.toHaveBeenCalled();

    global.fetch = vi.fn().mockResolvedValueOnce(jsonResponse({ data: {} }));
    const allowed = await authPost(
      new NextRequest(`${ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "x-csrf-token": "csrf-1",
          cookie: `${AGENCY_SESSION_COOKIE_NAME}=agency-jwt; ${AGENCY_CSRF_COOKIE_NAME}=csrf-1`,
        },
      }),
      authContext("logout"),
    );
    expect(allowed.status).toBe(200);
    expect(String(vi.mocked(global.fetch).mock.calls[0]?.[0])).toBe(
      `${API}/api/auth/logout`,
    );
    const cookies = setCookies(allowed);
    expect(cookies).toMatch(new RegExp(`${AGENCY_SESSION_COOKIE_NAME}=;`));
    expect(cookies).toMatch(new RegExp(`${AGENCY_PROFILE_COOKIE_NAME}=;`));
  });

  // Deploy — Dev 2026-11-13: on Cloud Run, Next standalone's request URL is its
  // bind address, so the API refused "Redirect URI host https://0.0.0.0:3012".
  it("uses the public Cloud Run host, not the bind address, for login, callback and logout", async () => {
    const bind = "https://0.0.0.0:3012";
    const host = "drts-dev-agency-portal-web-xyz.a.run.app";
    const publicOrigin = `https://${host}`;
    process.env.K_SERVICE = "drts-dev-agency-portal-web";
    try {
      const loginFetch = vi.fn().mockResolvedValueOnce(
        jsonResponse({
          data: {
            authorization_url: "https://accounts.google.com/o/oauth2/v2/auth",
            state: "s9",
            state_token: "state-token-9",
          },
        }),
      );
      global.fetch = loginFetch;
      const login = await authGet(
        new NextRequest(`${bind}/api/auth/agency/login`, { headers: { host } }),
        authContext("agency", "login"),
      );
      expect(login.status).toBe(307);
      expect(
        new URL(String(loginFetch.mock.calls[0]?.[0])).searchParams.get(
          "redirect_uri",
        ),
      ).toBe(`${publicOrigin}/api/auth/agency/callback`);

      const callbackFetch = vi.fn().mockResolvedValueOnce(
        jsonResponse({
          data: {
            access_token: "agency-jwt",
            agency: { agency_id: "agency_1", display_name: "測試機關" },
            role_code: "agency_viewer",
          },
        }),
      );
      global.fetch = callbackFetch;
      const envelope = encodeStateEnvelope({
        stateToken: "state-token-9",
        state: "s9",
        returnUrl: "/trip-records",
      });
      const callback = await authGet(
        new NextRequest(`${bind}/api/auth/agency/callback?code=c9&state=s9`, {
          headers: {
            host,
            cookie: `${AGENCY_OIDC_STATE_COOKIE_NAME}=${envelope}`,
          },
        }),
        authContext("agency", "callback"),
      );
      expect(callback.headers.get("location")).toBe(
        `${publicOrigin}/trip-records`,
      );
      const exchange = JSON.parse(
        String((callbackFetch.mock.calls[0]?.[1] as RequestInit).body),
      );
      expect(exchange.callbackUrl).toBe(
        `${publicOrigin}/api/auth/agency/callback`,
      );

      global.fetch = vi.fn().mockResolvedValueOnce(jsonResponse({ data: {} }));
      const logout = (origin: string) =>
        authPost(
          new NextRequest(`${bind}/api/auth/logout`, {
            method: "POST",
            headers: {
              host,
              origin,
              "x-csrf-token": "csrf-1",
              cookie: `${AGENCY_SESSION_COOKIE_NAME}=agency-jwt; ${AGENCY_CSRF_COOKIE_NAME}=csrf-1`,
            },
          }),
          authContext("logout"),
        );
      expect((await logout(publicOrigin)).status).toBe(200);
      expect((await logout("https://foreign.example.test")).status).toBe(403);
      // A direct Next server never trusts a caller's wrapper provenance.
      const forgedFetch = vi.fn().mockResolvedValueOnce(
        jsonResponse({
          data: {
            authorization_url: "https://accounts.google.com/o/oauth2/v2/auth",
            state: "s10",
            state_token: "state-token-10",
          },
        }),
      );
      global.fetch = forgedFetch;
      await authGet(
        new NextRequest(`${bind}/api/auth/agency/login`, {
          headers: { host, "x-drts-runtime-origin": "https://forged.test" },
        }),
        authContext("agency", "login"),
      );
      expect(
        new URL(String(forgedFetch.mock.calls[0]?.[0])).searchParams.get(
          "redirect_uri",
        ),
      ).toBe(`${publicOrigin}/api/auth/agency/callback`);
    } finally {
      delete process.env.K_SERVICE;
    }
  });

  it("the agency API proxy only forwards agency paths with the session bearer", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: { items: [] } }));
    global.fetch = fetchMock;
    const ok = await proxyGet(
      new NextRequest(`${ORIGIN}/api/agency/trip-records?month=2026-09`, {
        headers: { cookie: `${AGENCY_SESSION_COOKIE_NAME}=agency-jwt` },
      }),
      { params: Promise.resolve({ path: ["trip-records"] }) },
    );
    expect(ok.status).toBe(200);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `${API}/api/agency/trip-records?month=2026-09`,
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer agency-jwt",
    );

    const traversal = await proxyGet(
      new NextRequest(`${ORIGIN}/api/agency/x`, {
        headers: { cookie: `${AGENCY_SESSION_COOKIE_NAME}=agency-jwt` },
      }),
      { params: Promise.resolve({ path: ["..", "platform-admin"] }) },
    );
    expect(traversal.status).toBe(400);

    const noCsrf = await proxyPost(
      new NextRequest(`${ORIGIN}/api/agency/trip-records/export-jobs`, {
        method: "POST",
        body: "{}",
        headers: {
          origin: ORIGIN,
          cookie: `${AGENCY_SESSION_COOKIE_NAME}=agency-jwt; ${AGENCY_CSRF_COOKIE_NAME}=csrf-1`,
        },
      }),
      { params: Promise.resolve({ path: ["trip-records", "export-jobs"] }) },
    );
    expect(noCsrf.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
