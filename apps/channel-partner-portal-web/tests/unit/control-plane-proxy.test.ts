import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/control-plane-proxy/[...path]/route";

function contextFor(path: string[]) {
  return {
    params: Promise.resolve({ path }),
  };
}

function requestFor(path: string[], init?: RequestInit) {
  const request = new Request(
    `http://channel.example/control-plane-proxy/${path.join("/")}`,
    {
      ...init,
      method: "GET",
    },
  );

  return new NextRequest(request);
}

describe("channel partner portal control-plane proxy", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.DRTS_API_URL;
    delete process.env.DRTS_API_AUTH_AUDIENCE;
    delete process.env.DRTS_PARTNER_ID;
    delete process.env.DRTS_TENANT_ID;
    delete process.env.DRTS_PARTNER_PROGRAM_ID;
    delete process.env.DRTS_PARTNER_ENTRY_SLUG;
  });

  it("overrides hostile auth headers with canonical partner bootstrap identity", async () => {
    process.env.DRTS_PARTNER_ID = "partner_ead6bf3d-e858-47cc-bfe1-5a3742524118";
    process.env.DRTS_TENANT_ID = "tenant-demo-001";
    process.env.DRTS_PARTNER_PROGRAM_ID = "program-referral-community";
    process.env.DRTS_PARTNER_ENTRY_SLUG = "yuhe-residence";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(
      requestFor(["partner", "referral", "dashboard"], {
        headers: {
          "x-actor-type": "platform_admin",
          "x-actor-id": "spoofed-browser-actor",
          "x-partner-id": "spoofed-partner",
          "x-tenant-id": "spoofed-tenant",
          "x-partner-program-id": "spoofed-program",
          "x-partner-entry-slug": "bogus-public-entry",
          "x-scopes": "foundation:write,dispatch:write",
          "x-realm": "platform",
          "x-roles": "platform_admin",
          "x-role-families": "platform",
        },
      }),
      contextFor(["partner", "referral", "dashboard"]),
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [targetUrl, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    const headers = init.headers as Headers;

    expect(targetUrl.toString()).toBe(
      "http://localhost:3001/api/partner/referral/dashboard",
    );
    expect(headers.get("x-actor-type")).toBe("partner_api_key");
    expect(headers.get("x-actor-id")).toBe("partner_ead6bf3d-e858-47cc-bfe1-5a3742524118");
    expect(headers.get("x-partner-id")).toBe("partner_ead6bf3d-e858-47cc-bfe1-5a3742524118");
    expect(headers.get("x-tenant-id")).toBe("tenant-demo-001");
    expect(headers.get("x-partner-program-id")).toBe(
      "program-referral-community",
    );
    expect(headers.get("x-partner-entry-slug")).toBe("yuhe-residence");
    expect(headers.get("x-scopes")).toBe("billing:read");
    expect(headers.get("x-realm")).toBe("partner");
    expect(headers.get("x-roles")).toBe("partner");
    expect(headers.get("x-role-families")).toBe("partner");
  });

  it("never forwards IAP or client identity headers, keeping the partner identity and runtime ID token", async () => {
    // STAGING-RELEASE-RAIL-20261130: behind Cloud Run IAP, a forwarded
    // assertion would make the api treat this partner call as a workforce
    // login, and the email header is client-controllable.
    process.env.DRTS_API_URL = "https://api.staging.drts.invalid";
    process.env.DRTS_API_AUTH_AUDIENCE = "staging-api-audience";
    process.env.DRTS_PARTNER_ID = "partner_ead6bf3d-e858-47cc-bfe1-5a3742524118";
    process.env.DRTS_TENANT_ID = "tenant-demo-001";
    process.env.DRTS_PARTNER_PROGRAM_ID = "program-referral-community";
    process.env.DRTS_PARTNER_ENTRY_SLUG = "yuhe-residence";

    const fetchMock = vi.fn(async (url: URL | string) => {
      const target = new URL(String(url));
      if (target.hostname === "metadata.google.internal") {
        expect(target.searchParams.get("audience")).toBe(
          "staging-api-audience",
        );
        return new Response("runtime-id-token-fixture");
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(
      requestFor(["partner", "referral", "dashboard"], {
        headers: {
          "x-goog-iap-jwt-assertion": "header.payload.signature",
          "x-goog-authenticated-user-jwt": "header.payload.signature",
          "x-goog-authenticated-user-email":
            "accounts.google.com:spoofed@drts.invalid",
          "x-goog-authenticated-user-id": "accounts.google.com:1234",
          authorization: "Bearer browser-supplied",
        },
      }),
      contextFor(["partner", "referral", "dashboard"]),
    );

    expect(response.status).toBe(200);
    const apiCall = fetchMock.mock.calls.find(
      ([url]) => new URL(String(url)).hostname === "api.staging.drts.invalid",
    ) as unknown as [URL, RequestInit];
    const headers = apiCall[1].headers as Headers;
    for (const name of [
      "x-goog-iap-jwt-assertion",
      "x-goog-authenticated-user-jwt",
      "x-goog-authenticated-user-email",
      "x-goog-authenticated-user-id",
    ])
      expect(headers.get(name)).toBeNull();
    expect(headers.get("authorization")).toBe(
      "Bearer runtime-id-token-fixture",
    );
    expect(headers.get("x-actor-type")).toBe("partner_api_key");
    expect(headers.get("x-realm")).toBe("partner");
    expect(headers.get("x-partner-id")).toBe(
      "partner_ead6bf3d-e858-47cc-bfe1-5a3742524118",
    );
  });
});
