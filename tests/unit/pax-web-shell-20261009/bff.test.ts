import { createHash } from "node:crypto";
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import { NextRequest } from "next/server";
import type {
  OAuthCallbackResponse,
  OAuthStartResponse,
  VerifyOtpResponse,
} from "@drts/contracts";
import { PassengerClient } from "../../../packages/passenger-client/src/client.js";
import { apiWireResponse, fares, me } from "./api-wire-fixtures";

type PassengerRoute =
  typeof import("../../../apps/passenger-app-web/app/api/passenger-app/[...path]/route");

// Refresh results live in module memory, so every case gets a fresh route.
let GET: PassengerRoute["GET"];
let POST: PassengerRoute["POST"];
let DELETE: PassengerRoute["DELETE"];

beforeEach(async () => {
  vi.resetModules();
  ({ GET, POST, DELETE } =
    await import("../../../apps/passenger-app-web/app/api/passenger-app/[...path]/route"));
});

describe("Passenger BFF Route", () => {
  let originalEnv: NodeJS.ProcessEnv;
  let originalFetch: typeof global.fetch;

  beforeAll(() => {
    originalEnv = process.env;
    originalFetch = global.fetch;
  });

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      NODE_ENV: "production",
      DRTS_API_URL: "http://upstream.local",
      DRTS_API_AUTH_AUDIENCE: "test-audience",
    };
    global.fetch = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("rejects path traversal, encoded delimiters, and unauthorized routes", async () => {
    // Original POST traversal with actual Next-decoded params
    const traversalReq = new NextRequest(
      "http://localhost/api/passenger-app/auth/otp/%252e%252e/%252e%252e/%252e%252e/admin",
      { method: "POST", headers: { Origin: "http://localhost" } },
    );
    const traversalRes = await POST(traversalReq, {
      params: Promise.resolve({
        path: ["auth", "otp", "%2e%2e", "%2e%2e", "%2e%2e", "admin"],
      }),
    }); // Next.js decoding gives %2e%2e for double encoded in params
    expect(traversalRes.status).toBe(404);
    expect(global.fetch).not.toHaveBeenCalled();

    // Allowed-shaped GET oauth encoded dot
    const oauthReq = new NextRequest(
      "http://localhost/api/passenger-app/auth/oauth/%252e%252e",
    );
    const oauthRes = await GET(oauthReq, {
      params: Promise.resolve({ path: ["auth", "oauth", "%2e%2e"] }),
    });
    expect(oauthRes.status).toBe(404);
    expect(global.fetch).not.toHaveBeenCalled();

    const maliciousPaths = [
      { method: "GET", path: ["auth", "..", "admin"] },
      { method: "POST", path: ["auth", "%2e%2e", "admin"] },
      { method: "POST", path: ["auth", "otp", "..%2f..%2fadmin"] },
      { method: "POST", path: ["auth", "otp%2f..%2fadmin"] },
      { method: "POST", path: ["auth", "otp%5c..%5cadmin"] },
      { method: "GET", path: ["admin", "users"] },
      { method: "POST", path: ["auth", "otp-extra", "something"] }, // prefix collision
      { method: "GET", path: ["auth", "oauth", "google", "extra"] }, // extra segments
    ];

    for (const { method, path } of maliciousPaths) {
      const req = new NextRequest(
        `http://localhost/api/passenger-app/${path.join("/")}`,
        { method, headers: { Origin: "http://localhost" } },
      );
      const handler = method === "POST" ? POST : GET;
      const res = await handler(req, { params: Promise.resolve({ path }) });
      expect(res.status).toBe(404);
      expect(global.fetch).not.toHaveBeenCalled();
    }
  });

  it("allows legitimate explicit paths and asserts forwarding", async () => {
    const valid = [
      {
        method: "GET",
        path: ["auth", "providers"],
        expectedStatus: 200,
        mockResponse: new Response("ok", { status: 200 }),
      },
      {
        method: "POST",
        path: ["auth", "otp", "verify"],
        expectedStatus: 503,
        mockResponse: new Response(JSON.stringify({ accessToken: "a" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      },
      {
        method: "POST",
        path: ["auth", "otp", "request"],
        expectedStatus: 200,
        mockResponse: new Response(JSON.stringify({ challengeId: "123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      },
      {
        method: "POST",
        path: ["auth", "oauth", "google", "start"],
        expectedStatus: 200,
        mockResponse: Response.json(
          {
            data: {
              authUrl: "https://provider.example.test/authorize",
              transactionId: "12345678-1234-4234-8234-123456789abc",
              state: "oauth-state",
              expiresAt: new Date(Date.now() + 600000).toISOString(),
            },
          },
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      },
      {
        method: "POST",
        path: ["auth", "mfa", "verify"],
        expectedStatus: 503,
        mockResponse: new Response(JSON.stringify({ accessToken: "a" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      },
      {
        method: "POST",
        path: ["quotes"],
        expectedStatus: 200,
        mockResponse: new Response("ok", { status: 200 }),
      },
      {
        method: "POST",
        path: ["auth", "refresh"],
        expectedStatus: 401,
        mockResponse: new Response("ok", { status: 200 }),
      },
      {
        method: "POST",
        path: ["auth", "logout"],
        expectedStatus: 200,
        mockResponse: new Response("ok", { status: 200 }),
      },
      {
        method: "GET",
        path: ["me"],
        expectedStatus: 200,
        mockResponse: new Response("ok", { status: 200 }),
      },
      {
        method: "POST",
        path: ["rides"],
        expectedStatus: 200,
        mockResponse: new Response("ok", { status: 200 }),
      },
    ];
    for (const v of valid) {
      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("metadata"))
          return new Response("trusted-identity", { status: 200 });
        return v.mockResponse;
      });
      const req = new NextRequest(
        `http://localhost/api/passenger-app/${v.path.join("/")}`,
        {
          method: v.method,
          headers: { Origin: "http://localhost" },
          ...(v.path.join("/") === "auth/otp/request"
            ? {
                body: JSON.stringify({
                  provider: "email",
                  target: "pax@example.test",
                  purpose: "login",
                }),
              }
            : v.path.join("/") === "auth/oauth/google/start"
              ? {
                  body: JSON.stringify({
                    provider: "google",
                    purpose: "login",
                    redirectUri: "http://localhost/auth/callback/google",
                  }),
                }
              : {}),
        },
      );
      const handler = v.method === "POST" ? POST : GET;
      const res = await handler(req, {
        params: Promise.resolve({ path: v.path }),
      });
      expect(res.status).toBe(v.expectedStatus);
      expect(res.status).not.toBe(404);
      // We expect fetch to be called (unless it fails early due to no refresh token)
      if (v.path.join("/") !== "auth/refresh") {
        expect(global.fetch).toHaveBeenCalled();
      }
    }
  });

  it.each([
    ["GET", "rides", "?status=completed&limit=10&cursor=next-page", undefined],
    ["GET", "rides/active", "", undefined],
    ["GET", "rides/ride_123", "", undefined],
    ["GET", "rides/ride_123/receipt", "", undefined],
    ["POST", "rides/ride_123/cancel", "", {}],
    ["POST", "rides/ride_123/ratings", "", { rating: 5, comments: "謝謝" }],
  ])(
    "forwards the existing ride operation %s %s",
    async (method, path, query, body) => {
      const payload = { success: true, rideId: "ride_123" };
      global.fetch = vi
        .fn()
        .mockImplementation(async (url: string) =>
          url.includes("metadata.google.internal")
            ? new Response("trusted-identity")
            : apiWireResponse(payload),
        );
      const response = await (method === "POST" ? POST : GET)(
        new NextRequest(`http://localhost/api/passenger-app/${path}${query}`, {
          method,
          headers: {
            Origin: "http://localhost",
            Cookie: "pax_session=ride-session",
            "Content-Type": "application/json",
            "X-Request-Id": "ride-operation",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        { params: Promise.resolve({ path: path.split("/") }) },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: { success: true, ride_id: "ride_123" },
      });
      const upstream = vi
        .mocked(global.fetch)
        .mock.calls.find(([url]) =>
          String(url).startsWith("http://upstream.local/"),
        );
      expect(upstream?.[0]).toBe(
        `http://upstream.local/api/passenger-app/${path}${query}`,
      );
      expect(upstream?.[1]?.method).toBe(method);
      const headers = new Headers(upstream?.[1]?.headers);
      expect(headers.get("authorization")).toBe("Bearer ride-session");
      expect(headers.get("x-request-id")).toBe("ride-operation");
      if (body !== undefined)
        expect(
          JSON.parse(
            new TextDecoder().decode(upstream?.[1]?.body as ArrayBuffer),
          ),
        ).toEqual(body);
    },
  );

  it("streams existing ride events without waiting for the upstream to close", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
        controller.enqueue(
          new TextEncoder().encode('data: {"status":"assigned"}\n\n'),
        );
      },
    });
    global.fetch = vi.fn().mockImplementation(async (url: string) =>
      url.includes("metadata.google.internal")
        ? new Response("trusted-identity")
        : new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
            },
          }),
    );
    const response = await GET(
      new NextRequest(
        "http://localhost/api/passenger-app/rides/ride_123/events",
        {
          headers: { Cookie: "pax_session=ride-session" },
        },
      ),
      { params: Promise.resolve({ path: ["rides", "ride_123", "events"] }) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe(
      'data: {"status":"assigned"}\n\n',
    );
    controller.close();
    expect((await reader.read()).done).toBe(true);
  });

  it.each([
    "auth/otp/unsupported/extra",
    "auth/otp/verify/extra",
    "auth/oauth/unknown/admin/extra",
    "auth/oauth/unknown/start",
    "auth/oauth/google/admin",
  ])(
    "R20: rejects unauthorized POST %s before any metadata or API fetch",
    async (fullPath) => {
      // A permissive historical handler must reach a successful HTTP boundary,
      // not fail because the fetch stub returns undefined.
      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("metadata.google.internal"))
          return new Response("trusted-identity");
        return apiWireResponse({ success: true });
      });
      const req = new NextRequest(
        `https://ride.smarttransport.tw/api/passenger-app/${fullPath}`,
        {
          method: "POST",
          headers: { Origin: "https://ride.smarttransport.tw" },
          body: "{}",
        },
      );

      const res = await POST(req, {
        params: Promise.resolve({ path: fullPath.split("/") }),
      });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: "PASSENGER_PROXY_PATH_NOT_ALLOWED",
      });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.cookies.get("pax_session")).toBeUndefined();
      expect(res.cookies.get("pax_refresh")).toBeUndefined();
    },
  );

  it("R20: forwards public GET fares with trusted metadata identity", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    global.fetch = vi
      .fn()
      .mockImplementation(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url.includes("metadata.google.internal"))
          return new Response("trusted-identity");
        return apiWireResponse(fares);
      });
    const req = new NextRequest(
      "https://ride.smarttransport.tw/api/passenger-app/fares",
    );

    const res = await GET(req, {
      params: Promise.resolve({ path: ["fares"] }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: {
        current_version: {
          version: "test-v1",
          base_fare: 85,
          distance_increment_meters: 200,
        },
      },
      meta: { request_id: "pax-web-shell-regression" },
    });
    expect(calls).toHaveLength(2);
    const metadata = calls.find((call) =>
      call.url.includes("metadata.google.internal"),
    );
    expect(new URL(metadata!.url).searchParams.get("audience")).toBe(
      "test-audience",
    );
    expect(new Headers(metadata?.init?.headers).get("metadata-flavor")).toBe(
      "Google",
    );
    const upstream = calls.find(
      (call) => call.url === "http://upstream.local/api/passenger-app/fares",
    );
    expect(upstream?.init?.method).toBe("GET");
    expect(
      new Headers(upstream?.init?.headers).get("x-serverless-authorization"),
    ).toBe("Bearer trusted-identity");
    expect(
      new Headers(upstream?.init?.headers).get("authorization"),
    ).toBeNull();
  });

  it.each([
    { provider: "google", action: "start" },
    { provider: "google", action: "callback" },
    { provider: "facebook", action: "start" },
    { provider: "facebook", action: "callback" },
    { provider: "line", action: "start" },
    { provider: "line", action: "callback" },
  ])(
    "R20: forwards supported POST auth/oauth/$provider/$action",
    async ({ provider, action }) => {
      const payload: OAuthCallbackResponse | OAuthStartResponse =
        action === "callback"
          ? {
              result: "logged_in",
              drtsPassengerId: me.account.drtsPassengerId,
              accessToken: "oauth-access",
              refreshToken: "oauth-refresh",
            }
          : {
              authUrl: "https://provider.example.test/authorize",
              transactionId: "12345678-1234-4234-8234-123456789abc",
              expiresAt: new Date(Date.now() + 600000).toISOString(),
              state: "oauth-state",
            };
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      global.fetch = vi
        .fn()
        .mockImplementation(async (url: string, init?: RequestInit) => {
          calls.push({ url, init });
          if (url.includes("metadata.google.internal"))
            return new Response("trusted-identity");
          return apiWireResponse(payload);
        });
      const fullPath = `auth/oauth/${provider}/${action}`;
      const command =
        action === "callback"
          ? {
              code: "test-code",
              state: "oauth-state",
              provider,
            }
          : {
              provider,
              redirectUri: `https://ride.smarttransport.tw/auth/callback/${provider}`,
              purpose: "login",
            };
      const req = new NextRequest(
        `https://ride.smarttransport.tw/api/passenger-app/${fullPath}`,
        {
          method: "POST",
          headers: {
            Origin: "https://ride.smarttransport.tw",
            "Content-Type": "application/json",
            ...(action === "callback"
              ? {
                  Cookie: `pax_oauth_txn=${JSON.stringify({ provider, transactionId: "12345678-1234-4234-8234-123456789abc", state: "oauth-state", purpose: "login", session: "anonymous", expiresAt: Date.now() + 600000 })}`,
                }
              : {}),
          },
          body: JSON.stringify(command),
        },
      );

      const res = await POST(req, {
        params: Promise.resolve({ path: fullPath.split("/") }),
      });

      expect(res.status).toBe(200);
      expect(calls).toHaveLength(2);
      const upstream = calls.find(
        (call) =>
          call.url === `http://upstream.local/api/passenger-app/${fullPath}`,
      );
      expect(upstream?.init?.method).toBe("POST");
      expect(
        new Headers(upstream?.init?.headers).get("x-serverless-authorization"),
      ).toBe("Bearer trusted-identity");
      expect(
        new Headers(upstream?.init?.headers).get("authorization"),
      ).toBeNull();
      expect(
        JSON.parse(
          typeof upstream?.init?.body === "string"
            ? upstream.init.body
            : new TextDecoder().decode(upstream?.init?.body as ArrayBuffer),
        ),
      ).toEqual(
        action === "callback"
          ? {
              ...command,
              transactionId: "12345678-1234-4234-8234-123456789abc",
            }
          : command,
      );
      const body = await res.json();
      expect(body.meta.request_id).toBe("pax-web-shell-regression");
      expect(body.data).not.toHaveProperty("access_token");
      expect(body.data).not.toHaveProperty("refresh_token");
      expect(body.data).not.toHaveProperty("accessToken");
      expect(body.data).not.toHaveProperty("refreshToken");
      if (action === "callback") {
        expect(body.data).toEqual({
          result: "logged_in",
          drts_passenger_id: me.account.drtsPassengerId,
        });
        for (const [name, value] of [
          ["pax_session", "oauth-access"],
          ["pax_refresh", "oauth-refresh"],
        ]) {
          expect(res.cookies.get(name!)).toMatchObject({
            value,
            httpOnly: true,
            secure: true,
            sameSite: "lax",
            path: "/",
          });
        }
      } else {
        expect(body.data).toMatchObject({
          auth_url: "https://provider.example.test/authorize",
          transaction_id: "12345678-1234-4234-8234-123456789abc",
        });
        expect(res.cookies.get("pax_session")).toBeUndefined();
        expect(res.cookies.get("pax_refresh")).toBeUndefined();
      }
    },
  );

  it("adds security headers on success and error", async () => {
    global.fetch = vi.fn().mockImplementation(async (url) => {
      if (typeof url === "string" && url.includes("metadata"))
        return new Response("trusted");
      return Response.json({ success: true }, { status: 200 });
    });
    const req = new NextRequest("http://localhost/api/passenger-app/quotes", {
      method: "POST",
      headers: { Origin: "http://localhost" },
    });
    const res = await POST(req, {
      params: Promise.resolve({ path: ["quotes"] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toBeDefined();
  });

  it("handles login and redacts tokens while setting cookies (Secure/SameSite)", async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("metadata")) return new Response("trusted-identity");
      return apiWireResponse<VerifyOtpResponse>({
        result: "logged_in",
        accessToken: "sec-acc",
        refreshToken: "sec-ref",
      });
    });
    const req = new NextRequest(
      "http://localhost/api/passenger-app/auth/otp/verify",
      {
        method: "POST",
        headers: { Origin: "http://localhost" },
        body: JSON.stringify({}),
      },
    );
    const res = await POST(req, {
      params: Promise.resolve({ path: ["auth", "otp", "verify"] }),
    });
    expect(res.status).toBe(200);

    const accCookie = res.cookies.get("pax_session");
    expect(accCookie?.value).toBe("sec-acc");
    expect(accCookie?.httpOnly).toBe(true);
    expect(accCookie?.secure).toBe(true);
    expect(accCookie?.sameSite).toBe("lax");

    const refCookie = res.cookies.get("pax_refresh");
    expect(refCookie?.value).toBe("sec-ref");
    expect(refCookie?.httpOnly).toBe(true);
    expect(refCookie?.secure).toBe(true);
    expect(refCookie?.sameSite).toBe("lax");

    const responseJson = await res.json();
    expect(responseJson.data.access_token).toBeUndefined();
    expect(responseJson.data.refresh_token).toBeUndefined();
    expect(responseJson.data).toEqual({ result: "logged_in" });
    expect(responseJson.data).not.toHaveProperty("accessToken");
    expect(responseJson.data).not.toHaveProperty("refreshToken");
    expect(JSON.stringify(responseJson)).not.toContain("sec-acc");
    expect(JSON.stringify(responseJson)).not.toContain("sec-ref");
  });

  it("R17: browser client logs in through the actual BFF and hydrates its account without reading tokens", async () => {
    const upstreamCalls: Array<{ url: string; init: RequestInit | undefined }> =
      [];
    global.fetch = vi
      .fn()
      .mockImplementation(async (url: string, init?: RequestInit) => {
        upstreamCalls.push({ url, init });
        if (url.includes("metadata.google.internal"))
          return new Response("trusted-identity");
        if (url.endsWith("/me")) return apiWireResponse(me);
        return apiWireResponse<VerifyOtpResponse>({
          result: "logged_in",
          accessToken: "browser-inaccessible-access",
          refreshToken: "browser-inaccessible-refresh",
        });
      });
    let browserCookies = "";
    const browserPayloads: unknown[] = [];
    const serverResponses: Array<Awaited<ReturnType<typeof POST>>> = [];
    const client = new PassengerClient({
      baseUrl: "https://ride.smarttransport.tw",
      fetchFn: async (url, options) => {
        const req = new NextRequest(url, {
          method: options?.method ?? "GET",
          headers: {
            ...options?.headers,
            Origin: "https://ride.smarttransport.tw",
            Cookie: browserCookies,
          },
          body: options?.body ?? null,
        });
        const path = new URL(url).pathname
          .slice("/api/passenger-app/".length)
          .split("/");
        const handler = req.method === "POST" ? POST : GET;
        const response = await handler(req, {
          params: Promise.resolve({ path }),
        });
        serverResponses.push(response);
        // Simulate the browser's cookie jar; the client receives only JSON.
        if (response.cookies.get("pax_session")) {
          browserCookies = response.cookies
            .getAll()
            .map((cookie) => `${cookie.name}=${cookie.value}`)
            .join("; ");
        }
        const payload = await response.json();
        browserPayloads.push(payload);
        return {
          ok: response.ok,
          status: response.status,
          json: async () => payload,
        };
      },
    });

    const result = await client.login({
      target: "passenger@example.test",
      code: "123456",
      provider: "email",
      challenge: "challenge-123",
    });

    expect(result).toEqual({ result: "logged_in" });
    expect(client.sessionStatus).toEqual({
      isActive: true,
      account: me.account,
    });
    expect(browserPayloads).toHaveLength(2);
    expect(browserPayloads[0]).toMatchObject({ data: { result: "logged_in" } });
    expect(JSON.stringify(browserPayloads)).not.toMatch(
      /access[_]?token|refresh[_]?token|browser-inaccessible/i,
    );
    expect(upstreamCalls).toHaveLength(4);
    const accountCall = upstreamCalls.find((call) => call.url.endsWith("/me"));
    expect(new Headers(accountCall?.init?.headers).get("authorization")).toBe(
      "Bearer browser-inaccessible-access",
    );
    expect(new Headers(accountCall?.init?.headers).get("cookie")).toBeNull();
    for (const name of ["pax_session", "pax_refresh"]) {
      expect(serverResponses[0]?.cookies.get(name)).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
      });
    }
  });

  it("fails closed on partial/invalid tokens during login", async () => {
    const invalidPayloads = [
      { accessToken: "sec-acc" }, // access-only
      { refreshToken: "sec-ref" }, // refresh-only
      { accessToken: 123, refreshToken: "sec-ref" }, // non-string (number)
      { accessToken: "", refreshToken: "" }, // empty string pair
      { data: { access_token: "sec-acc" } }, // snake_case access-only
      { data: { refresh_token: "sec-ref" } }, // snake_case refresh-only
    ];

    for (const payload of invalidPayloads) {
      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("metadata")) return new Response("trusted-identity");
        return Response.json(payload, { status: 200 });
      });
      const req = new NextRequest(
        "http://localhost/api/passenger-app/auth/otp/verify",
        {
          method: "POST",
          headers: { Origin: "http://localhost" },
          body: JSON.stringify({}),
        },
      );
      const res = await POST(req, {
        params: Promise.resolve({ path: ["auth", "otp", "verify"] }),
      });
      expect(res.status).toBe(503);
      const data = await res.json();
      expect(data.error).toBe("INVALID_TOKEN_PAYLOAD");
      expect(res.cookies.get("pax_session")).toBeUndefined();
    }
  });

  it("handles OTP/OAuth initiation response correctly (R10 regression)", async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("metadata")) return new Response("trusted-identity");
      return Response.json(
        { challengeId: "c1", expiresIn: 300 },
        { status: 200 },
      );
    });
    const req = new NextRequest(
      "https://ride.smarttransport.tw/api/passenger-app/auth/otp/request",
      {
        method: "POST",
        headers: { Origin: "https://ride.smarttransport.tw" },
        body: JSON.stringify({
          provider: "email",
          target: "pax@example.test",
          purpose: "login",
        }),
      },
    );
    const res = await POST(req, {
      params: Promise.resolve({ path: ["auth", "otp", "request"] }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.challengeId).toBe("c1");
    expect(res.cookies.get("pax_session")).toBeUndefined();
  });

  it("auto-refreshes on 401 using shared trusted auth routine and rejects spoofed headers", async () => {
    let callCount = 0;
    global.fetch = vi
      .fn()
      .mockImplementation(async (url: string, init: any) => {
        if (url.includes("metadata.google.internal")) {
          return new Response("trusted-identity-token", { status: 200 });
        }
        callCount++;
        if (callCount === 1) {
          // First request to /account
          if (init.headers.get("x-actor-id"))
            return new Response("Spoofed", { status: 400 });
          if (init.headers.get("authorization") !== "Bearer expired-access")
            return new Response("Bad Token", { status: 400 });
          return new Response("Unauthorized", { status: 401 });
        }
        if (callCount === 2) {
          // Refresh request
          if (
            init.headers.get("x-serverless-authorization") !==
            "Bearer trusted-identity-token"
          ) {
            return new Response("Forbidden", { status: 403 });
          }
          let body = { refreshToken: "" };
          try {
            body =
              typeof init.body === "string"
                ? JSON.parse(init.body)
                : JSON.parse(new TextDecoder().decode(init.body));
          } catch {
            /* ignore */
          }
          if (body.refreshToken !== "stored-ref")
            return new Response("Bad Request", { status: 400 });
          return Response.json(
            { accessToken: "new-access", refreshToken: "new-ref" },
            { status: 200 },
          );
        }
        if (callCount === 3) {
          // Retry request
          if (init.headers.get("authorization") !== "Bearer new-access")
            return new Response("Bad Token", { status: 400 });
          return Response.json({ account: true }, { status: 200 });
        }
      });

    const req = new NextRequest("http://localhost/api/passenger-app/me", {
      headers: {
        Cookie: "pax_session=expired-access; pax_refresh=stored-ref",
        "X-Serverless-Authorization": "spoofed-header",
        "X-Actor-Id": "spoofed",
      },
    });
    const res = await GET(req, { params: Promise.resolve({ path: ["me"] }) });
    expect(res.status).toBe(200);

    const accCookie = res.cookies.get("pax_session");
    expect(accCookie?.value).toBe("new-access");
  });

  it("clears both cookies on automatic failed-retry network/401", async () => {
    const scenarios = [
      { networkError: false, status: 401 },
      { networkError: true, status: 401 }, // status 401 will be from the original call before retry
    ];
    for (const sc of scenarios) {
      let callCount = 0;
      let retryAuthHeader: string | null = null;
      let refreshBody: unknown;
      let refreshIdentityHeader: string | null = null;
      global.fetch = vi
        .fn()
        .mockImplementation(async (url: string, init: any) => {
          if (url.includes("metadata.google.internal")) {
            return new Response("trusted", { status: 200 });
          }
          callCount++;
          if (callCount === 1) {
            // Normal request -> 401
            return new Response("Unauthorized", { status: 401 });
          }
          if (callCount === 2) {
            // Refresh request -> success
            let body: any = {};
            if (init && init.body) {
              body =
                typeof init.body === "string"
                  ? JSON.parse(init.body)
                  : JSON.parse(new TextDecoder().decode(init.body));
            }
            refreshBody = body;
            refreshIdentityHeader = init.headers.get(
              "x-serverless-authorization",
            );
            return Response.json(
              { accessToken: "rotated-acc", refreshToken: "rotated-ref" },
              { status: 200 },
            );
          }
          if (callCount === 3) {
            // Retry request
            retryAuthHeader = init.headers.get("authorization") || null;
            if (sc.networkError) throw new Error("Network exception");
            return new Response("Unauthorized", { status: 401 });
          }
        });

      const req = new NextRequest("http://localhost/api/passenger-app/me", {
        headers: {
          Cookie: "pax_session=expired-access; pax_refresh=stored-ref",
        },
      });
      const res = await GET(req, { params: Promise.resolve({ path: ["me"] }) });

      expect(callCount).toBe(3);
      expect(refreshBody).toEqual({ refreshToken: "stored-ref" });
      expect(refreshIdentityHeader).toBe("Bearer trusted");
      expect(retryAuthHeader).toBe("Bearer rotated-acc");
      expect(res.status).toBe(sc.status);
      expect(res.cookies.get("pax_session")?.value).toBe("");
      expect(res.cookies.get("pax_session")?.maxAge).toBe(0);
      expect(res.cookies.get("pax_refresh")?.value).toBe("");
      expect(res.cookies.get("pax_refresh")?.maxAge).toBe(0);
    }
  });

  it("handles explicit refresh success and sets cookies (Secure/SameSite)", async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("metadata")) return new Response("trusted-identity");
      return Response.json(
        {
          data: {
            access_token: "fresh-acc",
            refresh_token: "fresh-ref",
            user: "def",
          },
          meta: {},
        },
        { status: 200 },
      );
    });
    const req = new NextRequest(
      "http://localhost/api/passenger-app/auth/refresh",
      {
        method: "POST",
        headers: {
          Origin: "http://localhost",
          Cookie: "pax_refresh=stored-ref",
        },
      },
    );
    const res = await POST(req, {
      params: Promise.resolve({ path: ["auth", "refresh"] }),
    });
    expect(res.status).toBe(200);

    const accCookie = res.cookies.get("pax_session");
    expect(accCookie?.value).toBe("fresh-acc");
    expect(accCookie?.httpOnly).toBe(true);
    expect(accCookie?.secure).toBe(true);
    expect(accCookie?.sameSite).toBe("lax");

    const refCookie = res.cookies.get("pax_refresh");
    expect(refCookie?.value).toBe("fresh-ref");
    expect(refCookie?.httpOnly).toBe(true);
    expect(refCookie?.secure).toBe(true);
    expect(refCookie?.sameSite).toBe("lax");

    const responseJson = await res.json();
    expect(responseJson.data.access_token).toBeUndefined();
    expect(responseJson.data.refresh_token).toBeUndefined();
    expect(responseJson.data.user).toBe("def");
  });

  it("clears both cookies on explicit refresh failure (network, parsing, invalid tokens)", async () => {
    const scenarios = [
      { ok: false, status: 503 },
      { ok: true, status: 200, data: {} },
      { ok: true, status: 200, data: { accessToken: "missing_ref" } },
      null, // network error
    ];

    for (const sc of scenarios) {
      if (sc === null) {
        global.fetch = vi.fn().mockImplementation(async (url) => {
          if (url.includes("metadata"))
            return new Response("token", { status: 200 });
          throw new Error("Network Error");
        });
      } else {
        global.fetch = vi.fn().mockImplementation(async (url) => {
          if (url.includes("metadata"))
            return new Response("token", { status: 200 });
          return sc.data
            ? Response.json(sc.data, { status: sc.status })
            : new Response("", { status: sc.status });
        });
      }

      const req = new NextRequest(
        "http://localhost/api/passenger-app/auth/refresh",
        {
          method: "POST",
          headers: {
            Origin: "http://localhost",
            Cookie: "pax_session=acc; pax_refresh=stored-ref",
          },
        },
      );
      const res = await POST(req, {
        params: Promise.resolve({ path: ["auth", "refresh"] }),
      });

      const accCookie = res.cookies.get("pax_session");
      const refCookie = res.cookies.get("pax_refresh");

      expect(accCookie?.value).toBe("");
      expect(refCookie?.value).toBe("");

      expect(res.status).toBe(401);
    }
  });

  it("asserts authorized revocation on logout and propagates failure", async () => {
    let callCount = 0;
    global.fetch = vi
      .fn()
      .mockImplementation(async (url: string, init: any) => {
        if (url.includes("metadata"))
          return new Response("token", { status: 200 });
        callCount++;
        if (url.includes("auth/logout")) {
          let body;
          try {
            body =
              typeof init.body === "string"
                ? JSON.parse(init.body)
                : JSON.parse(new TextDecoder().decode(init.body));
          } catch {
            body = {};
          }
          if (callCount === 1) {
            if (body.refreshToken !== "stored-ref")
              return new Response("Error", { status: 500 });
            return new Response("Unauthorized", { status: 401 });
          }
          if (callCount === 3) {
            if (body.refreshToken !== "new-ref")
              return new Response("Bad Request", { status: 400 });
            return new Response("", { status: 200 });
          }
        }
        if (url.includes("auth/refresh")) {
          return Response.json(
            { accessToken: "new-acc", refreshToken: "new-ref" },
            { status: 200 },
          );
        }
      });

    const req = new NextRequest(
      "http://localhost/api/passenger-app/auth/logout",
      {
        method: "POST",
        headers: {
          Origin: "http://localhost",
          Cookie: "pax_session=expired-access; pax_refresh=stored-ref",
        },
        body: "{}",
      },
    );

    const res = await POST(req, {
      params: Promise.resolve({ path: ["auth", "logout"] }),
    });
    expect(res.status).toBe(200);

    const accCookie = res.cookies.get("pax_session");
    expect(accCookie?.value).toBe("");
    expect(accCookie?.maxAge).toBe(0);
    const refCookie = res.cookies.get("pax_refresh");
    expect(refCookie?.value).toBe("");
    expect(refCookie?.maxAge).toBe(0);
  });

  it("propagates upstream failure if logout fails after retries, but still clears cookies", async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("metadata"))
        return new Response("token", { status: 200 });
      return new Response("Bad Request", { status: 400 }); // Failed request
    });

    const req = new NextRequest(
      "http://localhost/api/passenger-app/auth/logout",
      {
        method: "POST",
        headers: {
          Origin: "http://localhost",
          Cookie: "pax_session=acc; pax_refresh=stored-ref",
        },
      },
    );

    const res = await POST(req, {
      params: Promise.resolve({ path: ["auth", "logout"] }),
    });
    expect(res.status).toBe(400); // Propagated error status
    const accCookie = res.cookies.get("pax_session");
    expect(accCookie?.value).toBe("");
    expect(accCookie?.maxAge).toBe(0);
    const refCookie = res.cookies.get("pax_refresh");
    expect(refCookie?.value).toBe("");
    expect(refCookie?.maxAge).toBe(0);
  });

  it("clears cookies on logout even if network exception occurs (R14)", async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("metadata"))
        return new Response("token", { status: 200 });
      throw new Error("Network disconnect");
    });

    const req = new NextRequest(
      "http://localhost/api/passenger-app/auth/logout",
      {
        method: "POST",
        headers: {
          Origin: "http://localhost",
          Cookie: "pax_session=acc; pax_refresh=stored-ref",
        },
        body: "{}",
      },
    );

    const res = await POST(req, {
      params: Promise.resolve({ path: ["auth", "logout"] }),
    });
    expect(res.status).toBe(503);
    const accCookie = res.cookies.get("pax_session");
    expect(accCookie?.value).toBe("");
    expect(accCookie?.maxAge).toBe(0);
    const refCookie = res.cookies.get("pax_refresh");
    expect(refCookie?.value).toBe("");
    expect(refCookie?.maxAge).toBe(0);
  });

  it("clears cookies on logout even if metadata minting fails", async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("metadata")) throw new Error("Metadata failure");
      return new Response("ok", { status: 200 });
    });

    const req = new NextRequest(
      "http://localhost/api/passenger-app/auth/logout",
      {
        method: "POST",
        headers: {
          Origin: "http://localhost",
          Cookie: "pax_session=acc; pax_refresh=stored-ref",
        },
        body: "{}",
      },
    );

    const res = await POST(req, {
      params: Promise.resolve({ path: ["auth", "logout"] }),
    });
    expect(res.status).toBe(503);
    const accCookie = res.cookies.get("pax_session");
    expect(accCookie?.value).toBe("");
    expect(accCookie?.maxAge).toBe(0);
    const refCookie = res.cookies.get("pax_refresh");
    expect(refCookie?.value).toBe("");
    expect(refCookie?.maxAge).toBe(0);
  });

  it("rejects CSRF if origin doesn't match", async () => {
    const req = new NextRequest(
      "http://localhost/api/passenger-app/auth/otp/verify",
      {
        method: "POST",
        headers: { Origin: "http://evil.com" },
      },
    );
    const res = await POST(req, {
      params: Promise.resolve({ path: ["auth", "otp", "verify"] }),
    });
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toBe("CSRF_CHECK_FAILED");
  });
});

/**
 * Stands in for the API's session rules (PassengerAccountService): a refresh
 * credential works once, and presenting a spent one revokes the whole family.
 */
function singleUseSessionApi() {
  type Family = { revokedFor: string | null };
  type Credential = { family: Family; spent: boolean };
  const credentials = new Map<string, Credential>();
  const accessTokens = new Map<string, { family: Family; expired: boolean }>();
  let issued = 0;
  const refused = () =>
    Response.json({ error: { code: "invalid_grant" } }, { status: 401 });

  const api = {
    /** Refresh credentials presented to the API, in arrival order. */
    refreshes: [] as string[],
    /** Runs before the API answers a call; may throw or answer instead. */
    intercept: undefined as
      | ((path: string, credential: string) => unknown)
      | undefined,
    issue(family: Family = { revokedFor: null }) {
      issued += 1;
      const tokens = {
        access: `access-secret-${issued}`,
        refresh: `refresh-secret-${issued}`,
        family,
      };
      credentials.set(tokens.refresh, { family, spent: false });
      accessTokens.set(tokens.access, { family, expired: false });
      return tokens;
    },
    /** A session whose 900-second access token has run out. */
    expiredSession() {
      const tokens = api.issue();
      accessTokens.get(tokens.access)!.expired = true;
      return tokens;
    },
    expire(access: string) {
      accessTokens.get(access)!.expired = true;
    },
    fetch: vi.fn(async (url: string, init: any): Promise<Response> => {
      if (url.includes("metadata.google.internal"))
        return new Response("trusted", { status: 200 });
      const path = new URL(url).pathname.replace("/api/passenger-app/", "");
      const credential =
        typeof init.body === "string"
          ? (JSON.parse(init.body).refreshToken ?? "")
          : "";
      if (path === "auth/refresh") api.refreshes.push(credential);
      // Let every concurrent request reach the same point first.
      await new Promise((resolve) => setImmediate(resolve));
      const answer = await api.intercept?.(path, credential);
      if (answer instanceof Response) return answer;

      if (path === "auth/refresh") {
        const known = credentials.get(credential);
        if (!known) return refused();
        if (known.spent) {
          known.family.revokedFor ??= "refresh_reuse";
          return refused();
        }
        if (known.family.revokedFor) return refused();
        known.spent = true;
        const next = api.issue(known.family);
        return Response.json({
          data: {
            access_token: next.access,
            refresh_token: next.refresh,
            token_type: "Bearer",
          },
        });
      }
      if (path === "auth/logout") {
        const known = credentials.get(credential);
        if (known) known.family.revokedFor ??= "logout";
        return Response.json({ data: { success: true } });
      }
      const bearer = String(init.headers.get("authorization")).slice(7);
      const session = accessTokens.get(bearer);
      if (!session || session.expired || session.family.revokedFor)
        return Response.json(
          { error: { code: "unauthorized" } },
          { status: 401 },
        );
      if (path === "me" && init.method === "DELETE")
        session.family.revokedFor = "account_deleted";
      return Response.json({ data: { path } });
    }),
  };
  return api;
}

describe("Passenger BFF shared session refresh", () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;
  let api: ReturnType<typeof singleUseSessionApi>;
  let consoleOutput: string[];

  type Cookies = { access?: string; refresh: string };

  function call(method: string, path: string, cookies: Cookies) {
    const handler = { GET, POST, DELETE }[method]!;
    const request = new NextRequest(
      `http://localhost/api/passenger-app/${path}`,
      {
        method,
        headers: {
          Origin: "http://localhost",
          Cookie: [
            cookies.access && `pax_session=${cookies.access}`,
            `pax_refresh=${cookies.refresh}`,
          ]
            .filter(Boolean)
            .join("; "),
        },
      },
    );
    return handler(request, {
      params: Promise.resolve({ path: path.split("/") }),
    });
  }

  const cookiesOf = (response: Awaited<ReturnType<typeof call>>) => ({
    access: response.cookies.get("pax_session")?.value,
    refresh: response.cookies.get("pax_refresh")?.value,
  });
  const CLEARED = { access: "", refresh: "" };

  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  /** Expired session, refreshed once; `current` is what the browser now holds. */
  async function refreshedSession() {
    const old = api.expiredSession();
    const response = await call("GET", "me", old);
    expect(response.status).toBe(200);
    const current = cookiesOf(response) as Required<Cookies>;
    expect(current.refresh).not.toBe(old.refresh);
    expect(api.refreshes).toEqual([old.refresh]);
    return { old, current };
  }

  /** The retained result must be gone: the API sees the credential itself. */
  async function expectNoReuseOfRetainedResult(old: Cookies) {
    const before = api.refreshes.length;
    const late = await call("GET", "rides/r1", old);
    expect(api.refreshes.slice(before)).toEqual([old.refresh]);
    expect(late.status).toBe(401);
    expect(cookiesOf(late)).toEqual(CLEARED);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    process.env = {
      ...originalEnv,
      NODE_ENV: "production",
      DRTS_API_URL: "http://upstream.local",
      DRTS_API_AUTH_AUDIENCE: "test-audience",
    };
    api = singleUseSessionApi();
    global.fetch = api.fetch as unknown as typeof global.fetch;
    consoleOutput = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, level).mockImplementation((...args) => {
        consoleOutput.push(args.map(String).join(" "));
      });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    global.fetch = originalFetch;
    process.env = originalEnv;
    expect(consoleOutput.join("\n")).not.toMatch(/(access|refresh)-secret-/);
  });

  it.each([2, 6])(
    "refreshes once when %i requests meet the expired access token together",
    async (count) => {
      const old = api.expiredSession();
      const paths = [
        "me",
        "rides/r1",
        "rides",
        "fares",
        "settings",
        "rides/r2",
      ];

      const responses = await Promise.all(
        paths.slice(0, count).map((path) => call("GET", path, old)),
      );

      expect(responses.map((response) => response.status)).toEqual(
        Array(count).fill(200),
      );
      expect(api.refreshes).toEqual([old.refresh]);
      expect(old.family.revokedFor).toBeNull();
      for (const response of responses) {
        expect(cookiesOf(response)).toEqual({
          access: "access-secret-2",
          refresh: "refresh-secret-2",
        });
        expect(await response.text()).not.toMatch(/(access|refresh)-secret-/);
      }
    },
  );

  it("shares one refresh between an explicit and an automatic refresh", async () => {
    const old = api.expiredSession();
    const [explicit, automatic] = await Promise.all([
      call("POST", "auth/refresh", old),
      call("GET", "rides/r1", old),
    ]);

    expect([explicit.status, automatic.status]).toEqual([200, 200]);
    expect(api.refreshes).toEqual([old.refresh]);
    expect(old.family.revokedFor).toBeNull();
    expect(cookiesOf(explicit)).toEqual(cookiesOf(automatic));
    expect(await explicit.json()).toEqual({ data: { token_type: "Bearer" } });
  });

  it("keeps the sessions of different passengers apart", async () => {
    const first = api.expiredSession();
    const second = api.expiredSession();
    const [a, b] = await Promise.all([
      call("GET", "me", first),
      call("GET", "me", second),
    ]);

    expect([a.status, b.status]).toEqual([200, 200]);
    expect(api.refreshes).toEqual([first.refresh, second.refresh]);
    expect(cookiesOf(a)).not.toEqual(cookiesOf(b));
  });

  it("gives a late request with the old cookie the same credentials for 30 seconds", async () => {
    const { old, current } = await refreshedSession();

    advance(29_999);
    const late = await call("GET", "rides/r1", old);
    const lateExplicit = await call("POST", "auth/refresh", old);

    expect([late.status, lateExplicit.status]).toEqual([200, 200]);
    expect(cookiesOf(late)).toEqual(current);
    expect(cookiesOf(lateExplicit)).toEqual(current);
    expect(api.refreshes).toEqual([old.refresh]);
    expect(old.family.revokedFor).toBeNull();
  });

  it("sends a credential reused after 30 seconds to the API, which revokes the session", async () => {
    const { old, current } = await refreshedSession();

    // Using the retained result must not prolong it.
    advance(20_000);
    expect((await call("GET", "rides/r1", old)).status).toBe(200);
    advance(10_000);

    await expectNoReuseOfRetainedResult(old);
    expect(old.family.revokedFor).toBe("refresh_reuse");

    const owner = await call("GET", "me", current);
    expect(owner.status).toBe(401);
    expect(cookiesOf(owner)).toEqual(CLEARED);
  });

  it("removes the credentials from an idle process after 30 seconds", async () => {
    const { old } = await refreshedSession();
    const key = createHash("sha256").update(old.refresh).digest("hex");
    const remove = vi.spyOn(Map.prototype, "delete");

    vi.advanceTimersByTime(29_999);
    expect(remove).not.toHaveBeenCalledWith(key);
    vi.advanceTimersByTime(1);
    expect(remove).toHaveBeenCalledWith(key);
  });

  it("never puts the browser back on a credential that was rotated again", async () => {
    const { old, current } = await refreshedSession();
    // The second rotation is still running when the late request arrives.
    const [second, during] = await Promise.all([
      call("POST", "auth/refresh", current),
      call("GET", "rides/r1", old),
    ]);
    const after = await call("GET", "rides/r1", old);

    expect([second.status, during.status, after.status]).toEqual([
      200, 200, 200,
    ]);
    expect(api.refreshes).toEqual([old.refresh, current.refresh]);
    expect(cookiesOf(second).refresh).not.toBe(current.refresh);
    expect(cookiesOf(during)).toEqual(cookiesOf(second));
    expect(cookiesOf(after)).toEqual(cookiesOf(second));
    expect(old.family.revokedFor).toBeNull();
  });

  describe("after the session ends", () => {
    it.each([
      ["logout with the new cookie", "POST", "auth/logout", "current"],
      ["logout with the old cookie", "POST", "auth/logout", "old"],
      ["account deletion with the new cookie", "DELETE", "me", "current"],
      ["account deletion with the old cookie", "DELETE", "me", "old"],
    ] as const)(
      "drops the retained result: %s",
      async (_name, method, path, holder) => {
        const session = await refreshedSession();
        const ended = await call(method, path, session[holder]);
        expect(ended.status).toBe(200);
        expect(cookiesOf(ended)).toEqual(CLEARED);

        await expectNoReuseOfRetainedResult(session.old);
      },
    );

    it("drops every retained result of a session that was rotated twice", async () => {
      const { old, current } = await refreshedSession();
      const newest = cookiesOf(
        await call("POST", "auth/refresh", current),
      ) as Required<Cookies>;
      expect((await call("POST", "auth/logout", newest)).status).toBe(200);

      await expectNoReuseOfRetainedResult(old);
      await expectNoReuseOfRetainedResult(current);
    });

    it.each([
      ["is refused", 400, () => new Response("", { status: 400 })],
      [
        "loses its connection",
        503,
        () => {
          throw new Error("Network disconnect");
        },
      ],
    ])(
      "drops the retained result when logout %s",
      async (_name, status, fail) => {
        const { old, current } = await refreshedSession();
        api.intercept = (path) => (path === "auth/logout" ? fail() : undefined);
        const logout = await call("POST", "auth/logout", current);
        expect(logout.status).toBe(status);
        expect(cookiesOf(logout)).toEqual(CLEARED);

        await expectNoReuseOfRetainedResult(old);
      },
    );

    it("keeps the retained result when the API refuses the account deletion", async () => {
      const { old, current } = await refreshedSession();
      api.intercept = (path) =>
        path === "me" ? new Response("", { status: 409 }) : undefined;
      expect((await call("DELETE", "me", current)).status).toBe(409);

      const late = await call("GET", "rides/r1", old);
      expect(late.status).toBe(200);
      expect(cookiesOf(late)).toEqual(current);
      expect(old.family.revokedFor).toBeNull();
    });

    it("drops the retained result once its credential is refused", async () => {
      const { old, current } = await refreshedSession();
      api.expire(current.access);
      const refused = await call("GET", "rides/r1", old);
      expect(refused.status).toBe(401);
      expect(cookiesOf(refused)).toEqual(CLEARED);
      expect(api.refreshes).toEqual([old.refresh]);

      await expectNoReuseOfRetainedResult(old);
    });

    it("does not hand out or retain a refresh that logout overtook", async () => {
      const old = api.expiredSession();
      let releaseRefresh!: () => void;
      const held = new Promise<void>((resolve) => (releaseRefresh = resolve));
      // The API has rotated the credential; its answer is still on the way.
      let rotated: ReturnType<typeof api.issue> | undefined;
      api.intercept = async (path) => {
        if (path !== "auth/refresh" || rotated) return undefined;
        rotated = api.issue(old.family);
        await held;
        return Response.json({
          data: {
            access_token: rotated.access,
            refresh_token: rotated.refresh,
          },
        });
      };
      const waiting = [
        call("GET", "rides/r1", old),
        call("POST", "auth/refresh", old),
      ];
      await vi.waitFor(() => expect(rotated).toBeDefined());

      expect((await call("POST", "auth/logout", old)).status).toBe(200);
      releaseRefresh();

      for (const response of await Promise.all(waiting)) {
        expect(response.status).toBe(401);
        expect(cookiesOf(response)).toEqual(CLEARED);
      }
      expect(api.refreshes).toEqual([old.refresh]);
      await expectNoReuseOfRetainedResult(old);
    });
  });

  it.each([
    ["refuses it", () => new Response("", { status: 503 })],
    ["answers without tokens", () => Response.json({ data: {} })],
    [
      "cannot be reached",
      () => {
        throw new Error("Network Error");
      },
    ],
  ])("does not retain a refresh when the API %s", async (_name, fail) => {
    const old = api.expiredSession();
    api.intercept = (path) => (path === "auth/refresh" ? fail() : undefined);
    const failed = await Promise.all([
      call("GET", "me", old),
      call("GET", "rides/r1", old),
      call("POST", "auth/refresh", old),
    ]);
    for (const response of failed) {
      expect(response.status).toBe(401);
      expect(cookiesOf(response)).toEqual(CLEARED);
    }
    expect(api.refreshes).toEqual([old.refresh]);

    api.intercept = undefined;
    const retry = await call("GET", "me", old);
    expect(retry.status).toBe(200);
    expect(api.refreshes).toEqual([old.refresh, old.refresh]);
  });

  it("keeps at most 1000 refreshes, giving up the oldest result but never a running one", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = api.expiredSession();
    api.intercept = (path, credential) =>
      path === "auth/refresh" && credential === slow.refresh ? held : undefined;
    const running = call("POST", "auth/refresh", slow);
    await vi.waitFor(() => expect(api.refreshes).toEqual([slow.refresh]));

    const sessions = [];
    for (let index = 0; index < 1_000; index += 1) {
      const old = api.expiredSession();
      sessions.push({
        old,
        current: cookiesOf(await call("POST", "auth/refresh", old)),
      });
    }
    const joined = call("POST", "auth/refresh", slow);
    release();
    const results = await Promise.all([running, joined]);
    expect(results.map((response) => response.status)).toEqual([200, 200]);
    expect(slow.family.revokedFor).toBeNull();

    const [oldest, second] = sessions;
    const kept = await call("GET", "me", second!.old);
    expect(cookiesOf(kept)).toEqual(second!.current);
    await expectNoReuseOfRetainedResult(oldest!.old);
  });
});
