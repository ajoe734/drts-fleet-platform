import { describe, expect, it } from "vitest";

import { extractDeepLinkRegistrationParams } from "../../lib/driver-onboarding-deeplink";

describe("extractDeepLinkRegistrationParams", () => {
  it("parses standalone 6-digit onboarding deep links", () => {
    expect(
      extractDeepLinkRegistrationParams("drts-driver://onboarding?code=688168"),
    ).toEqual({ code: "688168" });
  });

  it("parses optional contact query parameter and trims formatting", () => {
    expect(
      extractDeepLinkRegistrationParams(
        "drts-driver://onboarding?registrationCode=888-168&phone=0912-345-678",
      ),
    ).toEqual({ code: "888168", contact: "0912345678" });
  });

  it("rejects invalid codes, unrelated hosts, or other URL schemes", () => {
    expect(
      extractDeepLinkRegistrationParams("drts-driver://onboarding?code=12345"),
    ).toBeNull();
    expect(
      extractDeepLinkRegistrationParams("drts-driver://shift?code=688168"),
    ).toBeNull();
    expect(
      extractDeepLinkRegistrationParams(
        "https://example.com/onboarding?code=688168",
      ),
    ).toBeNull();
    expect(extractDeepLinkRegistrationParams("")).toBeNull();
  });
});
