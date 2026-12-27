// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  consumeAuthReturnPath,
  loginPath,
  readAuthReturnTarget,
  saveAuthReturnTarget,
} from "../../../apps/passenger-app-web/lib/auth/return-path";

const RIDE_ID = "98Dab7a1-352b-4c63-811c-6447cc4e2437";
const SOURCE_KEY = "pax.auth.referral_source";

afterEach(() => sessionStorage.clear());

describe("F06 referral fallback source preservation in return-path", () => {
  it("preserves ref_source, ref_entry_slug, and ref_entry_host across OTP and OAuth and clears storage", () => {
    const search = new URLSearchParams({
      ref_source: "referral_embed_fallback",
      ref_entry_slug: "yuhe-residence",
      ref_entry_host: "property.example.test",
    });
    expect(consumeAuthReturnPath(search)).toBe("/?" + search.toString());
    expect(sessionStorage.getItem(SOURCE_KEY)).toBeNull();

    saveAuthReturnTarget(readAuthReturnTarget(search), search);
    expect(sessionStorage.getItem(SOURCE_KEY)).toBe(search.toString());
    expect(consumeAuthReturnPath()).toBe("/?" + search.toString());
    expect(sessionStorage.getItem(SOURCE_KEY)).toBeNull();
    expect(consumeAuthReturnPath()).toBe("/");
  });

  it("omits ref_entry_host when absent, whitespace-only, or unknown-host placeholder", () => {
    for (const host of [undefined, "", "   ", "unknown-host", "UNKNOWN-HOST"]) {
      const search = new URLSearchParams({
        ref_source: "referral_embed_fallback",
        ref_entry_slug: "yuhe-residence",
      });
      if (host !== undefined) search.set("ref_entry_host", host);
      const expected =
        "/?ref_source=referral_embed_fallback&ref_entry_slug=yuhe-residence";
      expect(consumeAuthReturnPath(search)).toBe(expected);
      saveAuthReturnTarget(readAuthReturnTarget(search), search);
      expect(consumeAuthReturnPath()).toBe(expected);
    }
  });

  it.each([
    ["other", "yuhe-residence"],
    ["referral_embed_fallback", ""],
    ["referral_embed_fallback", "   "],
    ["", "yuhe-residence"],
  ])("rejects ref_source='%s' with ref_entry_slug='%s'", (source, slug) => {
    const search = new URLSearchParams({
      ref_source: source,
      ref_entry_slug: slug,
      ref_entry_host: "property.example.test",
    });
    expect(consumeAuthReturnPath(search)).toBe("/");
    saveAuthReturnTarget(readAuthReturnTarget(search), search);
    expect(sessionStorage.getItem(SOURCE_KEY)).toBeNull();
    expect(consumeAuthReturnPath()).toBe("/");
  });

  it.each([
    ["account", "/account"],
    ["rides", "/rides"],
    [`ride:${RIDE_ID}`, `/rides/${RIDE_ID}`],
    [`receipt:${RIDE_ID}`, `/rides/${RIDE_ID}/receipt`],
  ] as const)(
    "keeps returnTo=%s ahead of referral fallback source in OTP and OAuth",
    (target, expectedPath) => {
      const search = new URL(loginPath(target), "https://example.test")
        .searchParams;
      search.set("ref_source", "referral_embed_fallback");
      search.set("ref_entry_slug", "yuhe-residence");
      search.set("ref_entry_host", "property.example.test");

      expect(consumeAuthReturnPath(search)).toBe(expectedPath);
      expect(sessionStorage.getItem(SOURCE_KEY)).toBeNull();

      saveAuthReturnTarget(readAuthReturnTarget(search), search);
      expect(sessionStorage.getItem(SOURCE_KEY)).toBeNull();
      expect(consumeAuthReturnPath()).toBe(expectedPath);
      expect(consumeAuthReturnPath()).toBe("/");
    },
  );

  it("discards stale referral source on a fresh login", () => {
    sessionStorage.setItem(
      SOURCE_KEY,
      "ref_source=referral_embed_fallback&ref_entry_slug=yuhe-residence&ref_entry_host=property.example.test",
    );
    expect(consumeAuthReturnPath(new URLSearchParams())).toBe("/");
    expect(sessionStorage.length).toBe(0);
  });

  it("sanitizes or rejects tampered storage entries", () => {
    sessionStorage.setItem(
      SOURCE_KEY,
      "ref_source=other&ref_entry_slug=yuhe-residence&evil=1",
    );
    expect(consumeAuthReturnPath()).toBe("/");
    expect(sessionStorage.length).toBe(0);

    sessionStorage.setItem(
      SOURCE_KEY,
      "ref_source=referral_embed_fallback&ref_entry_slug=yuhe-residence&evil=1&returnTo=account",
    );
    expect(consumeAuthReturnPath()).toBe(
      "/?ref_source=referral_embed_fallback&ref_entry_slug=yuhe-residence",
    );
    expect(sessionStorage.length).toBe(0);
  });
});
