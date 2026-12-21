import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
vi.mock(
  "@drts/tenant-auth",
  () => import("../../packages/tenant-auth/src/route-handlers"),
);
import {
  GET as tenantAuthGet,
  POST as tenantAuthPost,
} from "../../apps/tenant-console-web/app/api/auth/[...auth]/route";
import {
  TENANT_CSRF_COOKIE_NAME,
  TENANT_CSRF_HEADER_NAME,
  TENANT_OIDC_STATE_COOKIE_NAME,
  TENANT_SESSION_COOKIE_NAME,
} from "../../packages/tenant-auth/src/constants";
import {
  decodeStateEnvelope,
  encodeStateEnvelope,
} from "../../packages/tenant-auth/src/session";
import { GET as partnerAuthGet } from "../../apps/fleet-partner-portal-web/app/api/auth/[...auth]/route";
import { OidcPkceService } from "../../apps/api/src/modules/auth/oidc-pkce.service";
import { JwtAuthService } from "../../apps/api/src/common/auth/jwt-auth.service";
import { deepToSnakeCase } from "../../apps/api/src/common/snake-case.interceptor";
import { TenantPartnerService } from "../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import { AuditNotificationService } from "../../apps/api/src/modules/audit-notification/audit-notification.service";

function expectExpiredCookie(response: Response, name: string) {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(name + "="));
  expect(cookie?.split(";")[0]).toBe(name + "=");
  expect(cookie).toMatch(/;\s*Max-Age=0(?:;|$)/i);
  expect(cookie).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
}

describe("E2E-IAM-IDP-001: Web App BFF Cookie & OIDC PKCE Route Handler Integration Suite", () => {
  const jwtAuthService = new JwtAuthService();
  const tenantPartnerService = new TenantPartnerService(
    new AuditNotificationService(),
  );
  const oidcService = new OidcPkceService(jwtAuthService, tenantPartnerService);

  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.APP_ENV = "local";
    process.env.AUTH_MODE = "local";
    process.env.OIDC_MOCK_MODE = "true";
    process.env.JWT_SECRET = "test_jwt_secret_key_32_characters_long_min!";
    process.env.BFF_STATE_SECRET =
      "test_bff_state_secret_32_characters_long_min!";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("exercises Tenant Web App BFF login flow and sets HttpOnly drts_tenant_oidc_state cookie", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (url.toString().includes("/api/auth/tenant/login")) {
        const loginParams = oidcService.generateLoginParameters("tenant", {
          redirectUri: "http://localhost:3000/api/auth/tenant/callback",
        });
        return new Response(
          JSON.stringify(deepToSnakeCase({ data: loginParams })),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const req = new NextRequest(
      "http://localhost:3000/api/auth/login?redirect_uri=/dashboard",
    );
    const context = { params: Promise.resolve({ auth: ["login"] }) };

    const res = await tenantAuthGet(req, context);
    expect(res.status).toBe(307);

    const location = res.headers.get("location");
    expect(location).toContain("response_type=code");
    expect(location).toContain("code_challenge_method=S256");

    const stateCookie = res.cookies.get(TENANT_OIDC_STATE_COOKIE_NAME);
    expect(stateCookie).toBeDefined();
    expect(stateCookie?.httpOnly).toBe(true);

    const cookieData = decodeStateEnvelope(stateCookie!.value);
    expect(cookieData).not.toBeNull();
    expect(cookieData?.stateToken).toBeDefined();
    expect(cookieData?.codeVerifier).toBeUndefined();
    expect(cookieData?.returnUrl).toBe("/dashboard");
  });

  it("exercises Tenant Web App BFF callback flow, exchanges session with API via POST, and sets Secure HttpOnly drts_tenant_session cookie", async () => {
    const login = oidcService.generateLoginParameters("tenant", {
      redirectUri: "http://localhost:3000/api/auth/tenant/callback",
    });

    const req = new NextRequest(
      `http://localhost:3000/api/auth/callback?code=e2e_valid_code_001&state=${login.state}`,
    );
    const cookiePayload = encodeStateEnvelope({
      stateToken: login.stateToken,
      state: login.state,
      returnUrl: "/dashboard",
    });
    req.cookies.set(TENANT_OIDC_STATE_COOKIE_NAME, cookiePayload);

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, init) => {
        if (url.toString().includes("/api/auth/tenant/callback-session")) {
          const command = JSON.parse((init?.body as string) || "{}");
          const stateToken = new Headers(init?.headers).get(
            "x-oidc-state-token",
          );
          const session = await oidcService.exchangeTenantCallbackSession(
            command,
            stateToken ? { stateToken } : {},
          );
          return new Response(
            JSON.stringify(deepToSnakeCase({ data: session })),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return new Response("Not found", { status: 404 });
      });

    const context = { params: Promise.resolve({ auth: ["callback"] }) };
    const res = await tenantAuthGet(req, context);

    expect(fetchSpy).toHaveBeenCalled();
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost:3000/dashboard");

    const sessionCookie = res.cookies.get(TENANT_SESSION_COOKIE_NAME);
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.value).toBeTruthy();

    const csrfCookie = res.cookies.get(TENANT_CSRF_COOKIE_NAME);
    expect(csrfCookie).toBeDefined();

    expectExpiredCookie(res, TENANT_OIDC_STATE_COOKIE_NAME);
  });

  it("rejects a protocol-relative returnUrl on Tenant Web App BFF callback and falls back to same-origin root", async () => {
    const login = oidcService.generateLoginParameters("tenant", {
      redirectUri: "http://localhost:3000/api/auth/tenant/callback",
    });

    const req = new NextRequest(
      `http://localhost:3000/api/auth/callback?code=e2e_valid_code_002&state=${login.state}`,
    );
    const cookiePayload = encodeStateEnvelope({
      stateToken: login.stateToken,
      state: login.state,
      returnUrl: "//attacker.example",
    });
    req.cookies.set(TENANT_OIDC_STATE_COOKIE_NAME, cookiePayload);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url.toString().includes("/api/auth/tenant/callback-session")) {
        const command = JSON.parse((init?.body as string) || "{}");
        const stateToken = new Headers(init?.headers).get("x-oidc-state-token");
        const session = await oidcService.exchangeTenantCallbackSession(
          command,
          stateToken ? { stateToken } : {},
        );
        return new Response(
          JSON.stringify(deepToSnakeCase({ data: session })),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const context = { params: Promise.resolve({ auth: ["callback"] }) };
    const res = await tenantAuthGet(req, context);

    expect(res.status).toBe(307);
    const location = res.headers.get("location");
    expect(location).toBe("http://localhost:3000/");
    expect(location).not.toContain("attacker.example");
  });

  it("rejects a backslash returnUrl on Tenant Web App BFF callback and falls back to same-origin root", async () => {
    const login = oidcService.generateLoginParameters("tenant", {
      redirectUri: "http://localhost:3000/api/auth/tenant/callback",
    });

    const req = new NextRequest(
      `http://localhost:3000/api/auth/callback?code=e2e_valid_code_003&state=${login.state}`,
    );
    const cookiePayload = encodeStateEnvelope({
      stateToken: login.stateToken,
      state: login.state,
      returnUrl: "/\\attacker.example",
    });
    req.cookies.set(TENANT_OIDC_STATE_COOKIE_NAME, cookiePayload);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url.toString().includes("/api/auth/tenant/callback-session")) {
        const command = JSON.parse((init?.body as string) || "{}");
        const stateToken = new Headers(init?.headers).get("x-oidc-state-token");
        const session = await oidcService.exchangeTenantCallbackSession(
          command,
          stateToken ? { stateToken } : {},
        );
        return new Response(
          JSON.stringify(deepToSnakeCase({ data: session })),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const context = { params: Promise.resolve({ auth: ["callback"] }) };
    const res = await tenantAuthGet(req, context);

    expect(res.status).toBe(307);
    const location = res.headers.get("location");
    expect(location).toBe("http://localhost:3000/");
    expect(location).not.toContain("attacker.example");
  });

  it("exercises Fleet Partner Web App BFF login and callback flows", async () => {
    // FLEET-ONB-001: the BFF's login action now resolves partner_id from
    // this server env var only (never the client's query param), 503ing
    // FLEET_SELECTOR_REQUIRED when unset.
    process.env.DRTS_FLEET_PARTNER_ID = "fleet-demo-001";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url.toString().includes("/api/auth/partner/login")) {
        const loginParams = oidcService.generateLoginParameters("partner", {
          partnerId: "yuhe-residence",
          redirectUri: "http://localhost:3001/api/auth/callback",
        });
        return new Response(
          JSON.stringify(deepToSnakeCase({ data: loginParams })),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (url.toString().includes("/api/auth/partner/callback-session")) {
        const command = JSON.parse((init?.body as string) || "{}");
        const stateToken = (init?.headers as any)?.["x-oidc-state-token"];
        const session = await oidcService.exchangePartnerCallbackSession(
          command,
          { stateToken },
        );
        return new Response(
          JSON.stringify(deepToSnakeCase({ data: session })),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const loginReq = new NextRequest(
      "http://localhost:3001/api/auth/login?partner_id=yuhe-residence",
    );
    const loginContext = { params: Promise.resolve({ auth: ["login"] }) };
    const loginRes = await partnerAuthGet(loginReq, loginContext);

    expect(loginRes.status).toBe(307);
    const stateCookie = loginRes.cookies.get("drts_oidc_state");
    expect(stateCookie).toBeDefined();

    const partnerUserIdentityLinkRepo = (oidcService as any)
      .partnerUserIdentityLinkRepo;
    const code = "e2e_valid_partner_code_001";
    const sub = `sub_oidc_${createHash("sha256").update(code).digest("hex").slice(0, 12)}`;
    await partnerUserIdentityLinkRepo.resolveOrCreate({
      entrySlug: "yuhe-residence",
      partnerUserRef: sub,
    });

    const loginParams = oidcService.generateLoginParameters("partner", {
      partnerId: "yuhe-residence",
      redirectUri: "http://localhost:3001/api/auth/callback",
    });

    const callbackReq = new NextRequest(
      `http://localhost:3001/api/auth/callback?code=e2e_valid_partner_code_001&state=${loginParams.state}`,
    );
    callbackReq.cookies.set(
      "drts_oidc_state",
      JSON.stringify({
        stateToken: loginParams.stateToken,
        returnUrl: "/partner-dashboard",
      }),
    );

    const callbackContext = { params: Promise.resolve({ auth: ["callback"] }) };
    const callbackRes = await partnerAuthGet(callbackReq, callbackContext);

    expect(callbackRes.status).toBe(307);
    expect(callbackRes.headers.get("location")).toBe(
      "http://localhost:3001/partner-dashboard",
    );

    const sessionCookie = callbackRes.cookies.get("drts_session");
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie?.httpOnly).toBe(true);
  });

  it("rejects a protocol-relative returnUrl on Fleet Partner Web App BFF callback and falls back to same-origin root", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url.toString().includes("/api/auth/partner/callback-session")) {
        const command = JSON.parse((init?.body as string) || "{}");
        const stateToken = (init?.headers as any)?.["x-oidc-state-token"];
        const session = await oidcService.exchangePartnerCallbackSession(
          command,
          { stateToken },
        );
        return new Response(
          JSON.stringify(deepToSnakeCase({ data: session })),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const partnerUserIdentityLinkRepo = (oidcService as any)
      .partnerUserIdentityLinkRepo;
    const code = "e2e_valid_partner_code_002";
    const sub = `sub_oidc_${createHash("sha256").update(code).digest("hex").slice(0, 12)}`;
    await partnerUserIdentityLinkRepo.resolveOrCreate({
      entrySlug: "yuhe-residence",
      partnerUserRef: sub,
    });

    const loginParams = oidcService.generateLoginParameters("partner", {
      partnerId: "yuhe-residence",
      redirectUri: "http://localhost:3001/api/auth/callback",
    });

    const callbackReq = new NextRequest(
      `http://localhost:3001/api/auth/callback?code=${code}&state=${loginParams.state}`,
    );
    callbackReq.cookies.set(
      "drts_oidc_state",
      JSON.stringify({
        stateToken: loginParams.stateToken,
        returnUrl: "//attacker.example",
      }),
    );

    const callbackContext = { params: Promise.resolve({ auth: ["callback"] }) };
    const callbackRes = await partnerAuthGet(callbackReq, callbackContext);

    expect(callbackRes.status).toBe(307);
    const location = callbackRes.headers.get("location");
    expect(location).toBe("http://localhost:3001/");
    expect(location).not.toContain("attacker.example");
  });

  it("exercises logout flow with CSRF/Origin enforcement and deletes HttpOnly session cookies", async () => {
    const logoutContext = { params: Promise.resolve({ auth: ["logout"] }) };

    const missingCsrfReq = new NextRequest(
      "http://localhost:3000/api/auth/logout",
      { method: "POST" },
    );
    const missingCsrfRes = await tenantAuthPost(missingCsrfReq, logoutContext);
    expect(missingCsrfRes.status).toBe(403);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (
        url.toString().includes("/api/auth/logout") &&
        init?.method === "POST"
      ) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const logoutReq = new NextRequest("http://localhost:3000/api/auth/logout", {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
        [TENANT_CSRF_HEADER_NAME]: "valid-csrf-token",
      },
    });
    logoutReq.cookies.set(TENANT_CSRF_COOKIE_NAME, "valid-csrf-token");
    logoutReq.cookies.set(TENANT_SESSION_COOKIE_NAME, "active-session-token");

    const logoutRes = await tenantAuthPost(logoutReq, logoutContext);
    expect(logoutRes.status).toBe(200);

    for (const cookieName of [
      TENANT_SESSION_COOKIE_NAME,
      TENANT_CSRF_COOKIE_NAME,
      TENANT_OIDC_STATE_COOKIE_NAME,
    ]) {
      expectExpiredCookie(logoutRes, cookieName);
    }
  });
});
