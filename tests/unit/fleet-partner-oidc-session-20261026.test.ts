import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { ApiRequestError } from "../../apps/api/src/common/api-envelope";
import { toPublicPartnerAuthError } from "../../apps/api/src/common/iam-error-codes";
import { deepToSnakeCase } from "../../apps/api/src/common/snake-case.interceptor";
import {
  GET,
  POST,
} from "../../apps/fleet-partner-portal-web/app/api/auth/[...auth]/route";

const origin = "https://fleets.example.test";
const context = (action: string) => ({
  params: Promise.resolve({ auth: [action] }),
});
const request = (path: string, cookie?: string) =>
  new NextRequest(`${origin}/api/auth/${path}`, {
    ...(cookie ? { headers: { cookie } } : {}),
  });
const wire = (data: unknown, status = 200) =>
  new Response(JSON.stringify(deepToSnakeCase({ data })), {
    status,
    headers: { "content-type": "application/json" },
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Fleet production GET OIDC wire boundary (serializer, no local server)", () => {
  // Deploy — Dev 2026-11-13: NEXT_PUBLIC_API_URL=/control-plane-proxy is the
  // browser base; on the server it made every login a 500 "Invalid URL".
  it("calls the server API URL with the Cloud Run invoker proof, not the browser base", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "/control-plane-proxy");
    vi.stubEnv("DRTS_API_URL", "https://drts-dev-api-xyz.a.run.app");
    vi.stubEnv("DRTS_API_AUTH_AUDIENCE", "");
    // FLEET-ONB-001: the login action 503s FLEET_SELECTOR_REQUIRED without
    // this server-side selector.
    vi.stubEnv("DRTS_FLEET_PARTNER_ID", "fleet-demo-001");
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).startsWith("http://metadata.google.internal/"))
          return new Response("invoker-token");
        return wire({
          authorizationUrl: "https://issuer.example.test/authorize",
          stateToken: "opaque-state",
        });
      }),
    );
    const login = await GET(request("login"), context("login"));
    expect(login.status).toBe(307);
    const metadata = new URL(calls[0]!.url);
    expect(metadata.searchParams.get("audience")).toBe(
      "https://drts-dev-api-xyz.a.run.app",
    );
    const api = new URL(calls[1]!.url);
    expect(`${api.origin}${api.pathname}`).toBe(
      "https://drts-dev-api-xyz.a.run.app/api/auth/partner/login",
    );
    expect(api.searchParams.get("redirect_uri")).toBe(
      `${origin}/api/auth/callback`,
    );
    expect(calls[1]!.init?.headers).toMatchObject({
      "x-serverless-authorization": "Bearer invoker-token",
    });
  });

  it("keeps opaque state in HttpOnly cookie and exchanges snake_case session for secure cookies and current session", async () => {
    // FLEET-ONB-001: the login action 503s FLEET_SELECTOR_REQUIRED without
    // this server-side selector.
    vi.stubEnv("DRTS_FLEET_PARTNER_ID", "fleet-demo-001");
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes("partner/login"))
          return wire({
            authorizationUrl:
              "https://issuer.example.test/authorize?state=opaque",
            stateToken: "opaque-state",
          });
        if (String(url).includes("callback-session"))
          return wire({ accessToken: "signed-session-token" });
        if (String(url).endsWith("/api/auth/session"))
          return wire({ active: true, identity: { actorId: "user-1" } });
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const login = await GET(
      // partner_id=entry-1 is a client-supplied value; the BFF must ignore
      // it and resolve the server's own DRTS_FLEET_PARTNER_ID instead.
      request("login?redirect_uri=%2Ffleet%3Ftab%3Dhome&partner_id=entry-1"),
      context("login"),
    );
    expect(login.status).toBe(307);
    expect(login.headers.get("location")).toBe(
      "https://issuer.example.test/authorize?state=opaque",
    );
    expect(calls[0]!.url).toContain("partner_id=fleet-demo-001");
    expect(calls[0]!.url).not.toContain("entry-1");
    const state = login.cookies.get("drts_oidc_state")!;
    expect(state.value).toContain("opaque-state");
    expect(state.httpOnly).toBe(true);
    expect(state.secure).toBe(true);
    expect(state.sameSite).toBe("lax");
    expect(state.path).toBe("/");
    expect(state.maxAge).toBe(600);

    const callback = await GET(
      request(
        "callback?code=real-code&state=oidc-state",
        `drts_oidc_state=${encodeURIComponent(state.value)}`,
      ),
      context("callback"),
    );
    expect(callback.status).toBe(307);
    expect(callback.headers.get("location")).toBe(`${origin}/fleet?tab=home`);
    expect(calls[1]!.init?.headers).toMatchObject({
      "x-oidc-state-token": "opaque-state",
    });
    expect(JSON.parse(String(calls[1]!.init?.body))).toMatchObject({
      code: "real-code",
      state: "oidc-state",
      callbackUrl: `${origin}/api/auth/callback`,
    });
    const sessionCookie = callback.cookies.get("drts_session")!;
    expect(sessionCookie.value).toBe("signed-session-token");
    expect(sessionCookie.httpOnly).toBe(true);
    expect(sessionCookie.secure).toBe(true);
    expect(sessionCookie.sameSite).toBe("lax");
    expect(sessionCookie.path).toBe("/");
    expect(sessionCookie.maxAge).toBe(8 * 60 * 60);
    expect(callback.cookies.get("drts_csrf")?.httpOnly).toBe(false);
    expect(callback.cookies.get("drts_oidc_state")?.value).toBe("");

    const self = await GET(
      request("session", "drts_session=signed-session-token"),
      context("session"),
    );
    expect(self.status).toBe(200);
    expect(calls[2]!.init?.headers).toMatchObject({
      Authorization: "Bearer signed-session-token",
    });
    expect(await self.json()).toMatchObject({ data: { active: true } });
    const logout = await POST(
      request("logout", "drts_session=signed-session-token"),
      context("logout"),
    );
    expect(logout.cookies.get("drts_session")?.value).toBe("");
  });

  // Deploy — Dev 2026-11-13: behind runtime/web/control-plane-web-proxy.mjs the
  // child's own URL is http://127.0.0.1:3107. The wrapper supplies the browser
  // origin, as this app's control-plane-proxy already reads it.
  it("builds the callback and final redirect from the wrapper's browser origin", async () => {
    // FLEET-ONB-001: the login action 503s FLEET_SELECTOR_REQUIRED without
    // this server-side selector.
    vi.stubEnv("DRTS_FLEET_PARTNER_ID", "fleet-demo-001");
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return String(url).includes("partner/login")
          ? wire({
              authorizationUrl: "https://issuer.example.test/authorize",
              stateToken: "opaque-state",
            })
          : wire({ accessToken: "signed-session-token" });
      }),
    );
    const loopback = (path: string, cookie?: string) =>
      new NextRequest(`http://127.0.0.1:3107/api/auth/${path}`, {
        headers: {
          "x-drts-runtime-origin": origin,
          ...(cookie ? { cookie } : {}),
        },
      });

    const login = await GET(
      loopback("login?redirect_uri=%2Ffleet"),
      context("login"),
    );
    expect(new URL(calls[0]!.url).searchParams.get("redirect_uri")).toBe(
      `${origin}/api/auth/callback`,
    );
    const state = login.cookies.get("drts_oidc_state")!;
    const callback = await GET(
      loopback(
        "callback?code=real-code&state=oidc-state",
        `drts_oidc_state=${encodeURIComponent(state.value)}`,
      ),
      context("callback"),
    );
    expect(JSON.parse(String(calls[1]!.init?.body))).toMatchObject({
      callbackUrl: `${origin}/api/auth/callback`,
    });
    expect(callback.headers.get("location")).toBe(`${origin}/fleet`);
  });

  it("accepts a serialized callback exchange independently of the login reader", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => wire({ accessToken: "canonical-token" })),
    );
    const stateCookie = encodeURIComponent(
      JSON.stringify({
        stateToken: "original-state",
        codeVerifier: "pkce-verifier",
        returnUrl: "//attacker.example.test/escape",
      }),
    );
    const response = await GET(
      request(
        "callback?code=code&state=state",
        `drts_oidc_state=${stateCookie}`,
      ),
      context("callback"),
    );
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`${origin}/`);
    expect(response.cookies.get("drts_session")?.value).toBe("canonical-token");
    expect(vi.mocked(fetch).mock.calls[0]![1]).toMatchObject({
      headers: { "x-oidc-state-token": "original-state" },
    });
    expect(
      JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]?.body)),
    ).toMatchObject({ pkceVerifier: "pkce-verifier" });
  });

  it("denies missing state and upstream callback error without issuing a session", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "AUTH_SESSION_EXCHANGE_DENIED",
              message: "Invalid state",
            },
          }),
          { status: 400 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const missing = await GET(
      request("callback?code=code&state=s"),
      context("callback"),
    );
    expect(missing.status).toBe(307);
    expect(missing.headers.get("location")).toBe(
      `${origin}/login?error=AUTH_STATE_EXPIRED`,
    );
    expect(missing.cookies.get("drts_session")).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    const denied = await GET(
      request(
        "callback?code=code&state=s",
        `drts_oidc_state=${encodeURIComponent(JSON.stringify({ stateToken: "wrong" }))}`,
      ),
      context("callback"),
    );
    expect(denied.status).toBe(307);
    expect(denied.headers.get("location")).toBe(
      `${origin}/login?error=AUTH_SESSION_EXCHANGE_DENIED`,
    );
    expect(denied.cookies.get("drts_session")).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Fleet Google login failures return to /login", () => {
  // Synthetic values. None of them may reach the redirect or the page.
  const SECRETS = {
    code: "fake-authorization-code-5b1e",
    state: "fake-oidc-state-77aa",
    stateToken: "fake-state-token-c0de",
    invitation: "fake-invitation-token-9f3d",
    upstream: "fake upstream wording: subject sub_4821 is unbound",
    accessToken: "fake-access-token-31337",
  };
  const callbackQuery = `code=${SECRETS.code}&state=${SECRETS.state}`;
  const stateCookie = `drts_oidc_state=${encodeURIComponent(
    JSON.stringify({ stateToken: SECRETS.stateToken, returnUrl: "/fleet" }),
  )}`;

  type Upstream = () => Promise<Response>;
  const json = (body: unknown, status: number) => async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const apiError = (status: number, code: string) =>
    json({ error: { code, message: SECRETS.upstream } }, status);
  const html = (status: number) => async () =>
    new Response(`<html>${SECRETS.upstream}</html>`, { status });
  const down: Upstream = async () => {
    throw new Error(`connect ECONNREFUSED ${SECRETS.upstream}`);
  };
  // What the API really answers to a refused partner callback.
  const refusedPartner = async () => {
    const error = toPublicPartnerAuthError(
      new ApiRequestError(403, "IAM_MEMBERSHIP_NOT_ACTIVE", SECRETS.upstream),
    ) as ApiRequestError;
    return new Response(JSON.stringify(deepToSnakeCase(error.getResponse())), {
      status: error.getStatus(),
    });
  };

  async function expectReturnToLogin(
    response: Response,
    error: string,
    { clearsState = false } = {},
  ) {
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${origin}/login?error=${error}`,
    );
    expect(await response.text()).toBe("");
    const cookies = response.headers.getSetCookie();
    expect(cookies.join("\n")).not.toMatch(/drts_session|drts_csrf/);
    if (clearsState) {
      expect(cookies).toEqual([
        expect.stringMatching(
          /^drts_oidc_state=; Path=\/; Expires=Thu, 01 Jan 1970 00:00:00 GMT/,
        ),
      ]);
    }
    const sent = JSON.stringify([...response.headers]);
    for (const secret of Object.values(SECRETS)) {
      expect(sent).not.toContain(secret);
      expect(sent).not.toContain(encodeURIComponent(secret));
    }
  }

  it.each<{
    name: string;
    query: string;
    cookie?: string;
    upstream?: Upstream;
    error: string;
  }>([
    {
      name: "the person cancelled at Google",
      query: `error=access_denied&error_description=${encodeURIComponent(SECRETS.upstream)}&state=${SECRETS.state}`,
      cookie: stateCookie,
      error: "AUTH_LOGIN_CANCELLED",
    },
    {
      name: "a cancelled login also carries a code",
      query: `error=access_denied&${callbackQuery}`,
      cookie: stateCookie,
      error: "AUTH_LOGIN_CANCELLED",
    },
    {
      name: "Google reports another error",
      query: `error=server_error&state=${SECRETS.state}`,
      cookie: stateCookie,
      error: "AUTH_LOGIN_FAILED",
    },
    {
      name: "the authorization code is missing",
      query: `state=${SECRETS.state}`,
      cookie: stateCookie,
      error: "AUTH_LOGIN_FAILED",
    },
    {
      name: "the state cookie is missing",
      query: callbackQuery,
      error: "AUTH_STATE_EXPIRED",
    },
    {
      name: "the state cookie holds no state token",
      query: callbackQuery,
      cookie: `drts_oidc_state=${encodeURIComponent("{}")}`,
      error: "AUTH_STATE_EXPIRED",
    },
    {
      name: "the state is missing",
      query: `code=${SECRETS.code}`,
      cookie: stateCookie,
      error: "AUTH_STATE_EXPIRED",
    },
    {
      name: "the API refuses the account or the invitation",
      query: callbackQuery,
      cookie: stateCookie,
      upstream: refusedPartner,
      error: "AUTH_SESSION_EXCHANGE_DENIED",
    },
    {
      name: "the API refuses the state",
      query: callbackQuery,
      cookie: stateCookie,
      upstream: apiError(400, "AUTH_SESSION_EXCHANGE_DENIED"),
      error: "AUTH_SESSION_EXCHANGE_DENIED",
    },
    {
      name: "the API refuses with a code that is really a message",
      query: callbackQuery,
      cookie: stateCookie,
      upstream: apiError(403, SECRETS.upstream),
      error: "AUTH_SESSION_EXCHANGE_DENIED",
    },
    {
      name: "the API cannot be reached",
      query: callbackQuery,
      cookie: stateCookie,
      upstream: down,
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "the API fails with its own code",
      query: callbackQuery,
      cookie: stateCookie,
      upstream: apiError(500, "INTERNAL_SERVER_ERROR"),
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "a gateway answers 502 HTML",
      query: callbackQuery,
      cookie: stateCookie,
      upstream: html(502),
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "Cloud Run answers 403 without an API code",
      query: callbackQuery,
      cookie: stateCookie,
      upstream: json({ error: { code: 403, message: SECRETS.upstream } }, 403),
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "a 200 is not JSON",
      query: callbackQuery,
      cookie: stateCookie,
      upstream: html(200),
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "a 200 carries no access token",
      query: callbackQuery,
      cookie: stateCookie,
      upstream: json({ data: { note: SECRETS.accessToken } }, 200),
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
  ])("callback: $name", async ({ query, cookie, upstream, error }) => {
    const fetchMock = vi.fn(upstream ?? down);
    vi.stubGlobal("fetch", fetchMock);
    const response = await GET(
      request(`callback?${query}`, cookie),
      context("callback"),
    );
    await expectReturnToLogin(response, error, { clearsState: true });
    expect(fetchMock).toHaveBeenCalledTimes(upstream ? 1 : 0);
  });

  it.each<{
    name: string;
    invitation?: boolean;
    partnerId?: string;
    upstream?: Upstream;
    error: string;
  }>([
    {
      name: "the deployment names no fleet",
      partnerId: "",
      error: "FLEET_SELECTOR_REQUIRED",
    },
    {
      name: "the API refuses the login",
      upstream: apiError(400, "AUTH_SESSION_EXCHANGE_DENIED"),
      error: "AUTH_LOGIN_FAILED",
    },
    {
      name: "the API refuses the invitation token",
      invitation: true,
      upstream: apiError(400, "FIELD_REQUIRED"),
      error: "INVITATION_INVALID",
    },
    {
      // validateRedirectUri: a new invitation would not help.
      name: "the API refuses this site's callback address, not the invitation",
      invitation: true,
      upstream: apiError(400, "AUTH_SESSION_EXCHANGE_DENIED"),
      error: "AUTH_LOGIN_FAILED",
    },
    {
      name: "Google login is switched off",
      invitation: true,
      upstream: apiError(503, "AUTH_OIDC_UNAVAILABLE"),
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "the API cannot be reached",
      upstream: down,
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "the API cannot be reached for an invitation",
      invitation: true,
      upstream: down,
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "the API answer is not JSON",
      upstream: html(200),
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
    {
      name: "the API answer has no Google address",
      upstream: json({ data: { note: SECRETS.accessToken } }, 200),
      error: "AUTH_CALLBACK_UNAVAILABLE",
    },
  ])(
    "login start: $name",
    async ({ invitation, partnerId = "fleet-demo-001", upstream, error }) => {
      vi.stubEnv("DRTS_FLEET_PARTNER_ID", partnerId);
      const fetchMock = vi.fn(upstream ?? down);
      vi.stubGlobal("fetch", fetchMock);
      const response = await GET(
        request(
          `login?redirect_uri=%2Ffleet${invitation ? `&token=${SECRETS.invitation}` : ""}`,
        ),
        context("login"),
      );
      await expectReturnToLogin(response, error);
      expect(fetchMock).toHaveBeenCalledTimes(upstream ? 1 : 0);
    },
  );

  it("returns to the wrapper's browser origin, not the loopback child", async () => {
    const response = await GET(
      new NextRequest(
        `http://127.0.0.1:3107/api/auth/callback?${callbackQuery}`,
        { headers: { "x-drts-runtime-origin": origin } },
      ),
      context("callback"),
    );
    await expectReturnToLogin(response, "AUTH_STATE_EXPIRED", {
      clearsState: true,
    });
  });

  it("keeps JSON errors on the paths that programs call", async () => {
    const session = await GET(request("session"), context("session"));
    expect(session.status).toBe(401);
    expect(await session.json()).toEqual({
      active: false,
      error: "AUTHENTICATION_REQUIRED",
    });
    const sessions = await GET(request("sessions"), context("sessions"));
    expect(sessions.status).toBe(401);
    expect(await sessions.json()).toHaveProperty("error");
  });
});

describe("Fleet invitation login recovery", () => {
  const cookie = (name: string, value: string) =>
    name + "=" + encodeURIComponent(value);
  const grant = (state: string) =>
    wire({
      authorizationUrl: "https://accounts.google.com/authorize?state=" + state,
      stateToken: "sealed-" + state,
      state,
    });
  it.each(["refused", "cancelled"])(
    "retains an invitation after a %s attempt, then signs in and clears it",
    async (result) => {
      vi.stubEnv("DRTS_FLEET_PARTNER_ID", "fleet-demo-001");
      const fetchApi = vi.fn().mockResolvedValueOnce(grant("first"));
      if (result === "refused") {
        fetchApi.mockResolvedValueOnce(
          new Response(
            JSON.stringify({ error: { code: "AUTH_CREDENTIALS_INVALID" } }),
            { status: 401 },
          ),
        );
      }
      fetchApi
        .mockResolvedValueOnce(grant("second"))
        .mockResolvedValueOnce(wire({ accessToken: "success" }));
      vi.stubGlobal("fetch", fetchApi);
      const start = await GET(
        request("login?token=original-link-secret&redirect_uri=%2Fdrivers"),
        context("login"),
      );
      const saved = start.cookies.get("drts_fleet_invite_retry")!;
      expect(saved).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: "strict",
        path: "/api/auth/login",
        maxAge: 600,
      });
      expect(JSON.stringify([...start.headers])).not.toContain(
        "original-link-secret",
      );

      const failure = await GET(
        request(
          "callback?state=first&" +
            (result === "refused"
              ? "code=wrong-account"
              : "error=access_denied"),
          cookie(
            "drts_oidc_state",
            start.cookies.get("drts_oidc_state")!.value,
          ),
        ),
        context("callback"),
      );
      expect(failure.headers.get("location")).toBe(
        origin + "/login?error=INVITATION_LOGIN_RETRY",
      );
      expect(failure.cookies.get("drts_oidc_state")?.value).toBe("");
      expect(failure.cookies.get("drts_session")).toBeUndefined();
      expect(failure.cookies.get("drts_csrf")).toBeUndefined();
      expect(JSON.stringify([...failure.headers])).not.toContain(
        "sealed-first",
      );

      const retry = await GET(
        request(
          "login?retry_invitation=1&partner_id=untrusted&redirect_uri=/other",
          cookie(saved.name, saved.value),
        ),
        context("login"),
      );
      const [url, init] = fetchApi.mock.calls.at(-1)!;
      expect(new URL(url).pathname).toBe("/api/auth/partner/invitation-login");
      expect(init.headers["x-oidc-state-token"]).toBe("sealed-first");
      expect(JSON.parse(init.body)).toEqual({
        partnerId: "fleet-demo-001",
        redirectUri: origin + "/api/auth/callback",
      });
      expect(retry.cookies.get(saved.name)).toBeUndefined();
      const success = await GET(
        request(
          "callback?state=second&code=invited",
          cookie(
            "drts_oidc_state",
            retry.cookies.get("drts_oidc_state")!.value,
          ),
        ),
        context("callback"),
      );
      expect(success.headers.get("location")).toBe(origin + "/drivers");
      expect(success.cookies.get("drts_session")?.value).toBe("success");
      expect(success.cookies.get(saved.name)).toMatchObject({
        value: "",
        path: saved.path,
      });
      expect(fetchApi.mock.calls.at(-1)![1].headers["x-oidc-state-token"]).toBe(
        "sealed-second",
      );
    },
  );

  it.each([undefined, "not-json", "{}"])(
    "never falls back to ordinary login when the saved invitation is missing or invalid (%s)",
    async (value) => {
      vi.stubEnv("DRTS_FLEET_PARTNER_ID", "fleet-demo-001");
      const fetchApi = vi.fn();
      vi.stubGlobal("fetch", fetchApi);
      const retry = await GET(
        request(
          "login?retry_invitation=1",
          value && cookie("drts_fleet_invite_retry", value),
        ),
        context("login"),
      );
      expect(retry.headers.get("location")).toBe(
        origin + "/login?error=INVITATION_RESTART_REQUIRED",
      );
      expect(fetchApi).not.toHaveBeenCalled();
    },
  );

  it("ignores and clears a pending invitation on deliberate ordinary login", async () => {
    vi.stubEnv("DRTS_FLEET_PARTNER_ID", "fleet-demo-001");
    const fetchApi = vi.fn().mockResolvedValueOnce(grant("regular"));
    vi.stubGlobal("fetch", fetchApi);
    const start = await GET(
      request(
        "login",
        cookie(
          "drts_fleet_invite_retry",
          JSON.stringify({ stateToken: "old" }),
        ),
      ),
      context("login"),
    );
    expect(new URL(fetchApi.mock.calls[0]![0]).pathname).toBe(
      "/api/auth/partner/login",
    );
    expect(start.cookies.get("drts_fleet_invite_retry")?.value).toBe("");
  });
});
