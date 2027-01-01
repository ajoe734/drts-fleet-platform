import { afterEach, describe, expect, it, vi } from "vitest";

import {
  resolveStandaloneFallbackEntry,
  resolveTransportEntryHost,
} from "../../../../apps/referral-embed-web/lib/embed-fallback-entry";

// SR-REFERRAL-001 (R07 / C021): the referral embed's fallback screen used to
// "recover" by linking back into the same /embed/<entrySlug> route via
// buildHref(context, { state: "fallback" }) — never actually leaving the
// embed host. A resident whose handoff failed would click "前往獨立叫車網站"
// and land right back on the same blocked embed, sometimes tripping the
// entry-host allowlist into a 403. resolveStandaloneFallbackEntry() is the
// fix: it only ever returns a destination that (a) is a real configured
// absolute URL and (b) resolves to a different host than the embed itself,
// so the loop this finding describes cannot recur.
describe("SR-REFERRAL-001: referral embed fallback entry resolution", () => {
  const ORIGINAL_ENV = process.env.REFERRAL_EMBED_STANDALONE_URL;

  afterEach(() => {
    if (ORIGINAL_ENV === undefined) {
      delete process.env.REFERRAL_EMBED_STANDALONE_URL;
    } else {
      process.env.REFERRAL_EMBED_STANDALONE_URL = ORIGINAL_ENV;
    }
    vi.unstubAllEnvs();
  });

  it("returns null (no fake fallback) when no standalone URL is configured", () => {
    delete process.env.REFERRAL_EMBED_STANDALONE_URL;

    const entry = resolveStandaloneFallbackEntry({
      entrySlug: "yuhe-residence",
      entryHost: "app.fabrikam-living.example",
      currentHost: "refer.smarttransport.tw",
    });

    expect(entry).toBeNull();
  });

  it("returns a real external destination with source attribution when configured on a different host", () => {
    process.env.REFERRAL_EMBED_STANDALONE_URL = "https://ride.drts.com.tw/book";

    const entry = resolveStandaloneFallbackEntry({
      entrySlug: "yuhe-residence",
      entryHost: "app.fabrikam-living.example",
      currentHost: "refer.smarttransport.tw",
    });

    expect(entry).not.toBeNull();
    expect(entry?.hostLabel).toBe("ride.drts.com.tw");

    const url = new URL(entry!.url);
    expect(url.host).toBe("ride.drts.com.tw");
    expect(url.pathname).toBe("/book");
    expect(url.searchParams.get("ref_source")).toBe("referral_embed_fallback");
    expect(url.searchParams.get("ref_entry_slug")).toBe("yuhe-residence");
    expect(url.searchParams.get("ref_entry_host")).toBe(
      "app.fabrikam-living.example",
    );
  });

  it("refuses a same-host configuration so it cannot recreate the fallback -> embed -> blocked loop", () => {
    process.env.REFERRAL_EMBED_STANDALONE_URL =
      "https://refer.smarttransport.tw/embed/yuhe-residence?state=fallback";

    const entry = resolveStandaloneFallbackEntry({
      entrySlug: "yuhe-residence",
      entryHost: "app.fabrikam-living.example",
      currentHost: "refer.smarttransport.tw",
    });

    expect(entry).toBeNull();
  });

  it("is case-insensitive when comparing the configured host against the current host", () => {
    process.env.REFERRAL_EMBED_STANDALONE_URL = "https://REFER.smarttransport.tw/embed/x";

    const entry = resolveStandaloneFallbackEntry({
      entrySlug: "yuhe-residence",
      entryHost: null,
      currentHost: "refer.smarttransport.tw",
    });

    expect(entry).toBeNull();
  });

  it("rejects non-http(s) schemes", () => {
    process.env.REFERRAL_EMBED_STANDALONE_URL = "javascript:alert(1)";

    const entry = resolveStandaloneFallbackEntry({
      entrySlug: "yuhe-residence",
      entryHost: null,
      currentHost: "refer.smarttransport.tw",
    });

    expect(entry).toBeNull();
  });

  it("rejects an unparseable configured value instead of throwing", () => {
    process.env.REFERRAL_EMBED_STANDALONE_URL = "not a url";

    expect(() =>
      resolveStandaloneFallbackEntry({
        entrySlug: "yuhe-residence",
        entryHost: null,
        currentHost: "refer.smarttransport.tw",
      }),
    ).not.toThrow();

    const entry = resolveStandaloneFallbackEntry({
      entrySlug: "yuhe-residence",
      entryHost: null,
      currentHost: "refer.smarttransport.tw",
    });
    expect(entry).toBeNull();
  });

  it("omits ref_entry_host when no entry host is known", () => {
    process.env.REFERRAL_EMBED_STANDALONE_URL = "https://ride.drts.com.tw/book";

    const entry = resolveStandaloneFallbackEntry({
      entrySlug: "yuhe-residence",
      entryHost: null,
      currentHost: "refer.smarttransport.tw",
    });

    expect(entry).not.toBeNull();
    const url = new URL(entry!.url);
    expect(url.searchParams.has("ref_entry_host")).toBe(false);
  });

  it.each([
    "unknown-host",
    "UNKNOWN-HOST",
    "   ",
    "not a host",
    "https://partner.example/path",
    "user:pass@partner.example",
  ])("omits ref_entry_host for placeholder or invalid host '%s'", (badHost) => {
    process.env.REFERRAL_EMBED_STANDALONE_URL =
      "https://ride.drts.com.tw/login";

    const entry = resolveStandaloneFallbackEntry({
      entrySlug: "yuhe-residence",
      entryHost: badHost,
      currentHost: "refer.smarttransport.tw",
    });

    expect(entry).not.toBeNull();
    const url = new URL(entry!.url);
    expect(url.searchParams.get("ref_source")).toBe("referral_embed_fallback");
    expect(url.searchParams.get("ref_entry_slug")).toBe("yuhe-residence");
    expect(url.searchParams.has("ref_entry_host")).toBe(false);
  });

  it.each([
    ["localhost:37519", "localhost:37519"],
    ["App.Fabrikam-Living.Example", "app.fabrikam-living.example"],
    ["  https://App.Fabrikam-Living.Example  ", "app.fabrikam-living.example"],
  ])("normalizes valid entry host '%s' to '%s'", (rawHost, expectedHost) => {
    process.env.REFERRAL_EMBED_STANDALONE_URL =
      "https://ride.drts.com.tw/login";

    const entry = resolveStandaloneFallbackEntry({
      entrySlug: "yuhe-residence",
      entryHost: rawHost,
      currentHost: "refer.smarttransport.tw",
    });

    expect(entry).not.toBeNull();
    const url = new URL(entry!.url);
    expect(url.searchParams.get("ref_entry_host")).toBe(expectedHost);
  });
});

describe("F06 resolveTransportEntryHost precedence and placeholder exclusion", () => {
  it("follows requestedEntryHost > sessionEntryHost > registeredEntryHost and normalizes casing", () => {
    expect(
      resolveTransportEntryHost({
        requestedEntryHost: "  Explicit.Partner.Example  ",
        sessionEntryHost: "session.partner.example",
        registeredEntryHost: "registered.partner.example",
      }),
    ).toBe("explicit.partner.example");

    expect(
      resolveTransportEntryHost({
        requestedEntryHost: null,
        sessionEntryHost: "Session.Partner.Example",
        registeredEntryHost: "registered.partner.example",
      }),
    ).toBe("session.partner.example");

    expect(
      resolveTransportEntryHost({
        requestedEntryHost: null,
        sessionEntryHost: null,
        registeredEntryHost: "Registered.Partner.Example",
      }),
    ).toBe("registered.partner.example");
  });

  it("falls through placeholder, blank, and invalid higher-precedence hosts", () => {
    expect(
      resolveTransportEntryHost({
        requestedEntryHost: "unknown-host",
        sessionEntryHost: "session.partner.example",
        registeredEntryHost: "registered.partner.example",
      }),
    ).toBe("session.partner.example");

    expect(
      resolveTransportEntryHost({
        requestedEntryHost: "   ",
        sessionEntryHost: "UNKNOWN-HOST",
        registeredEntryHost: "localhost:37519",
      }),
    ).toBe("localhost:37519");

    expect(
      resolveTransportEntryHost({
        requestedEntryHost: "https://partner.example/path",
        sessionEntryHost: "user:pass@partner.example",
        registeredEntryHost: "registered.partner.example",
      }),
    ).toBe("registered.partner.example");
  });

  it("returns null when all host sources are missing, placeholder, or invalid", () => {
    expect(
      resolveTransportEntryHost({
        requestedEntryHost: null,
        sessionEntryHost: undefined,
        registeredEntryHost: null,
      }),
    ).toBeNull();

    expect(
      resolveTransportEntryHost({
        requestedEntryHost: "unknown-host",
        sessionEntryHost: "UNKNOWN-HOST",
        registeredEntryHost: "not a host",
      }),
    ).toBeNull();
  });
});
