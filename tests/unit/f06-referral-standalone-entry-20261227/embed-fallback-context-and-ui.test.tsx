// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PartnerChannelEntryRecord } from "@drts/contracts";

const ports = vi.hoisted(() => ({
  headers: new Headers({ host: "refer.smarttransport.tw" }),
  entry: vi.fn(),
  session: vi.fn(),
}));

vi.mock("next/headers", () => ({
  headers: async () => ports.headers,
}));
vi.mock(
  "../../../apps/referral-embed-web/node_modules/next/headers.js",
  () => ({
    headers: async () => ports.headers,
  }),
);
vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: ({
      children,
      href,
      ...props
    }: {
      children: React.ReactNode;
      href: string;
      [key: string]: unknown;
    }) => React.createElement("a", { href, ...props }, children),
  };
});
vi.mock("../../../apps/referral-embed-web/lib/embed-api", async (original) => ({
  ...(await original<
    typeof import("../../../apps/referral-embed-web/lib/embed-api")
  >()),
  getPartnerEntry: ports.entry,
}));
vi.mock(
  "../../../apps/referral-embed-web/lib/embed-partner-session",
  async (original) => ({
    ...(await original<
      typeof import("../../../apps/referral-embed-web/lib/embed-partner-session")
    >()),
    getReferralEmbedSession: ports.session,
  }),
);

import {
  resolveEmbedContext,
  type EmbedContext,
} from "../../../apps/referral-embed-web/lib/embed-context";
import { PassengerEmbed } from "../../../apps/referral-embed-web/components/passenger-embed";
import {
  consumeAuthReturnPath,
  readAuthReturnTarget,
  saveAuthReturnTarget,
} from "../../../apps/passenger-app-web/lib/auth/return-path";

function makeEntry(entryHost: string | null): PartnerChannelEntryRecord {
  return {
    partnerId: "partner-001",
    partnerCode: "yuhe",
    partnerType: "referral_channel",
    programId: "program-001",
    programCode: "REFERRAL_COMMUNITY",
    tenantId: "tenant-001",
    bankCode: null,
    entrySlug: "yuhe-residence",
    displayName: "法碧康物業",
    businessDispatchSubtype: "enterprise_dispatch",
    authMode: "partner_api_key",
    eligibilityMode: "none",
    entryHost,
    entryPath: "/embed/yuhe-residence",
    themeAccent: "#0F766E",
    brandingMetadata: {
      displayName: "法碧康物業",
      themeAccent: "#0F766E",
      supportEmail: null,
      supportPhone: "0800-911-200",
    },
    eligibilityContract: null,
    status: "active",
    activeFlag: true,
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    auditMetadata: {},
  } as unknown as PartnerChannelEntryRecord;
}

function makeSession(entryHost: string) {
  return {
    handoffId: "handoff-001",
    partnerEntrySlug: "yuhe-residence",
    entryHost,
    drtsPassengerId: "passenger-001",
    identityActive: true,
    navigationContext: undefined,
    consent: { requiredScopes: [], bundleVersion: null, grantedAt: null },
    identity: {
      actorType: "referral_passenger",
      actorId: "passenger-001",
      realm: "partner",
      authMode: "partner_api_key",
      roleFamilies: ["partner"],
      roles: ["referral_passenger"],
      scopes: ["partner:book"],
      tenantId: "tenant-001",
      partnerId: "partner-001",
      partnerProgramId: "program-001",
      partnerEntrySlug: "yuhe-residence",
      drtsPassengerId: "passenger-001",
    },
  };
}

function makeUiContext(overrides: Partial<EmbedContext> = {}): EmbedContext {
  return {
    entry: makeEntry("localhost:37519"),
    session: null,
    state: "fallback",
    screen: "book",
    requestedScreen: null,
    handoff: { apiKey: null, partnerUserRef: null },
    decision: {
      allowedEntryHosts: ["localhost:37519"],
      allowedPostMessageOrigins: ["http://localhost:37519"],
      contentSecurityPolicy:
        "base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors http://localhost:37519",
      requestedEntryHost: "localhost:37519",
      sourceOrigin: "http://localhost:37519",
      block: false,
      blockReason: null,
      xFrameOptions: null,
    },
    accent: "#0F766E",
    strings: {
      appName: "法碧康物業",
      displayName: "法碧康物業",
      supportPhone: "0800-911-200",
    },
    issues: ["fallback:missing_embed_session"],
    fallbackEntry: {
      url: "https://ride.smarttransport.tw/login?ref_source=referral_embed_fallback&ref_entry_slug=yuhe-residence&ref_entry_host=localhost%3A37519",
      hostLabel: "ride.smarttransport.tw",
    },
    ...overrides,
  };
}

beforeEach(() => {
  sessionStorage.clear();
  vi.stubEnv("REFERRAL_EMBED_SESSION_SECRET", "unit-test-session-secret");
  vi.stubEnv("REFERRAL_EMBED_DEMO", "false");
  vi.stubEnv("REFERRAL_EMBED_ALLOWED_HOSTS", "localhost:37519");
  vi.stubEnv(
    "REFERRAL_EMBED_STANDALONE_URL",
    "https://ride.smarttransport.tw/login",
  );
  ports.headers = new Headers({
    host: "refer.smarttransport.tw",
    referer: "http://localhost:37519/mobile",
  });
  ports.entry.mockReset().mockResolvedValue(makeEntry("localhost:37519"));
  ports.session.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("F06 resolveEmbedContext preserves known registered entryHost on fallback", () => {
  it("preserves registered entry.entryHost on canonical no-session no-query entry and survives OTP/OAuth return-path", async () => {
    const context = await resolveEmbedContext({ entrySlug: "yuhe-residence" });

    expect(context.state).toBe("fallback");
    expect(context.fallbackEntry).not.toBeNull();
    const url = new URL(context.fallbackEntry!.url);
    expect(url.origin + url.pathname).toBe(
      "https://ride.smarttransport.tw/login",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ref_source: "referral_embed_fallback",
      ref_entry_slug: "yuhe-residence",
      ref_entry_host: "localhost:37519",
    });

    const expectedReturn =
      "/?ref_source=referral_embed_fallback&ref_entry_slug=yuhe-residence&ref_entry_host=localhost%3A37519";
    expect(consumeAuthReturnPath(url.searchParams)).toBe(expectedReturn);
    saveAuthReturnTarget(
      readAuthReturnTarget(url.searchParams),
      url.searchParams,
    );
    expect(consumeAuthReturnPath()).toBe(expectedReturn);
  });

  it("prefers explicit requested entryHost over registered entry.entryHost", async () => {
    vi.stubEnv(
      "REFERRAL_EMBED_ALLOWED_HOSTS",
      "explicit.partner.example registered.partner.example",
    );
    ports.headers = new Headers({
      host: "refer.smarttransport.tw",
      referer: "https://explicit.partner.example/mobile",
    });
    ports.entry.mockResolvedValue(makeEntry("registered.partner.example"));

    const context = await resolveEmbedContext({
      entrySlug: "yuhe-residence",
      entryHost: "explicit.partner.example",
    });

    const url = new URL(context.fallbackEntry!.url);
    expect(url.searchParams.get("ref_entry_host")).toBe(
      "explicit.partner.example",
    );
  });

  it("prefers session.entryHost over registered entry.entryHost when query entryHost is absent", async () => {
    vi.stubEnv(
      "REFERRAL_EMBED_ALLOWED_HOSTS",
      "session.partner.example registered.partner.example",
    );
    ports.headers = new Headers({
      host: "refer.smarttransport.tw",
      referer: "https://session.partner.example/mobile",
    });
    ports.entry.mockResolvedValue(makeEntry("registered.partner.example"));
    ports.session.mockResolvedValue(makeSession("session.partner.example"));

    const context = await resolveEmbedContext({
      entrySlug: "yuhe-residence",
      state: "fallback",
    });

    const url = new URL(context.fallbackEntry!.url);
    expect(url.searchParams.get("ref_entry_host")).toBe(
      "session.partner.example",
    );
  });

  it.each([
    null,
    "",
    "   ",
    "unknown-host",
    "UNKNOWN-HOST",
    "not a host",
    "https://partner.example/path",
    "user:pass@partner.example",
  ])(
    "omits ref_entry_host when registered entry.entryHost is %s",
    async (badHost) => {
      ports.entry.mockResolvedValue(makeEntry(badHost));

      const context = await resolveEmbedContext({
        entrySlug: "yuhe-residence",
      });

      expect(context.state).toBe("fallback");
      expect(context.fallbackEntry).not.toBeNull();
      const url = new URL(context.fallbackEntry!.url);
      expect(url.searchParams.get("ref_source")).toBe(
        "referral_embed_fallback",
      );
      expect(url.searchParams.get("ref_entry_slug")).toBe("yuhe-residence");
      expect(url.searchParams.has("ref_entry_host")).toBe(false);
    },
  );
});

describe("F06 FallbackScreen opens standalone entry outside iframe", () => {
  it("renders target=_blank and rel=noopener noreferrer only on the standalone fallback link", () => {
    const context = makeUiContext();
    render(<PassengerEmbed context={context} />);

    const standaloneLink = screen.getByRole("link", {
      name: "前往獨立叫車網站",
    });
    expect(standaloneLink.getAttribute("href")).toBe(
      context.fallbackEntry!.url,
    );
    expect(standaloneLink.getAttribute("target")).toBe("_blank");
    expect(standaloneLink.getAttribute("rel")).toBe("noopener noreferrer");

    const backToCommunityLink = screen.getByRole("link", {
      name: "回社區 App",
    });
    expect(backToCommunityLink.getAttribute("target")).toBeNull();
  });

  it("keeps the unsupported screen transition link inside the iframe", () => {
    render(
      <PassengerEmbed context={makeUiContext({ state: "unsupported" })} />,
    );

    const toFallbackLink = screen.getByRole("link", {
      name: "前往獨立叫車網站",
    });
    expect(toFallbackLink.getAttribute("href")).toContain("state=fallback");
    expect(toFallbackLink.getAttribute("target")).toBeNull();
  });

  it("renders honest unconfigured notice with no standalone link when fallbackEntry is null", () => {
    render(
      <PassengerEmbed
        context={makeUiContext({ state: "fallback", fallbackEntry: null })}
      />,
    );

    expect(screen.getByText("尚無替代入口")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "前往獨立叫車網站" })).toBeNull();
  });
});
