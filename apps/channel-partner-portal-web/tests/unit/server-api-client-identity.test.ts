import { afterEach, describe, expect, it, vi } from "vitest";

// STAGING-RELEASE-RAIL-20261130: the server data client sends only the partner
// bootstrap identity upstream. IAP identity headers stay at this host.
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({
      "x-goog-iap-jwt-assertion": "header.payload.signature",
      "x-goog-authenticated-user-email":
        "accounts.google.com:spoofed@drts.invalid",
      "x-goog-authenticated-user-id": "accounts.google.com:1234",
      "x-request-id": "request-fixture",
    }),
}));

describe("channel partner server api client identity", () => {
  afterEach(() => {
    for (const key of [
      "DRTS_API_URL",
      "DRTS_API_AUTH_AUDIENCE",
      "DRTS_PARTNER_ID",
      "DRTS_TENANT_ID",
      "DRTS_PARTNER_PROGRAM_ID",
      "DRTS_PARTNER_ENTRY_SLUG",
    ])
      delete process.env[key];
    vi.unstubAllGlobals();
  });

  it("does not forward IAP or client identity headers to the api", async () => {
    process.env.DRTS_API_URL = "https://api.staging.drts.invalid";
    process.env.DRTS_API_AUTH_AUDIENCE = "staging-api-audience";
    process.env.DRTS_PARTNER_ID =
      "partner_ead6bf3d-e858-47cc-bfe1-5a3742524118";
    process.env.DRTS_TENANT_ID = "tenant-demo-001";
    process.env.DRTS_PARTNER_PROGRAM_ID = "program-referral-community";
    process.env.DRTS_PARTNER_ENTRY_SLUG = "yuhe-residence";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("runtime-id-token-fixture")),
    );

    const { getServerReferralPartnerClient } =
      await import("@/lib/api-client.server");
    const { client } = await getServerReferralPartnerClient();
    const sent = Object.fromEntries(
      Object.entries(
        (client as unknown as { defaultHeaders: Record<string, string> })
          .defaultHeaders,
      ).map(([key, value]) => [key.toLowerCase(), value]),
    );

    for (const name of [
      "x-goog-iap-jwt-assertion",
      "x-goog-authenticated-user-email",
      "x-goog-authenticated-user-id",
    ])
      expect(sent).not.toHaveProperty(name);
    expect(sent["x-request-id"]).toBe("request-fixture");
    expect(sent.authorization).toBe("Bearer runtime-id-token-fixture");
    expect(sent["x-realm"]).toBe("partner");
    expect(sent["x-actor-type"]).toBe("partner_api_key");
  });
});
