// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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

describe("F06 separates transport entryHost from display placeholder across all embed navigation", () => {
  function makeUnknownHostContext(
    overrides: Partial<EmbedContext> = {},
    registeredEntryHost: string | null = null,
  ): EmbedContext {
    return makeUiContext({
      entry: makeEntry(registeredEntryHost),
      session: null,
      decision: {
        allowedEntryHosts: ["localhost:37519"],
        allowedPostMessageOrigins: ["http://localhost:37519"],
        contentSecurityPolicy:
          "base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors http://localhost:37519",
        requestedEntryHost: null,
        sourceOrigin: "http://localhost:37519",
        block: false,
        blockReason: null,
        xFrameOptions: null,
      },
      fallbackEntry: {
        url: "https://ride.smarttransport.tw/login?ref_source=referral_embed_fallback&ref_entry_slug=yuhe-residence",
        hostLabel: "ride.smarttransport.tw",
      },
      ...overrides,
    });
  }

  it.each([null, "unknown-host"])(
    "omits entryHost from UnsupportedScreen transition link when entry.entryHost is %s",
    (registeredHost) => {
      render(
        <PassengerEmbed
          context={makeUnknownHostContext(
            { state: "unsupported" },
            registeredHost,
          )}
        />,
      );

      const toFallbackLink = screen.getByRole("link", {
        name: "前往獨立叫車網站",
      });
      expect(toFallbackLink.getAttribute("href")).toBe(
        "/embed/yuhe-residence?state=fallback",
      );
      expect(toFallbackLink.getAttribute("target")).toBeNull();
      // Display chrome still retains the placeholder label when unknown.
      expect(screen.getByText("unknown-host")).toBeTruthy();
    },
  );

  it("omits entryHost from ReauthScreen links when unknown and preserves precedence when known", () => {
    const { rerender } = render(
      <PassengerEmbed context={makeUnknownHostContext({ state: "reauth" })} />,
    );

    const returnLink = screen.getByRole("link", {
      name: /回 法碧康物業 重新進入/,
    });
    const laterLink = screen.getByRole("link", { name: "稍後再試" });
    expect(returnLink.getAttribute("href")).toBe(
      "/embed/yuhe-residence?state=handoff",
    );
    expect(laterLink.getAttribute("href")).toBe(
      "/embed/yuhe-residence?state=fallback",
    );

    rerender(
      <PassengerEmbed
        context={makeUnknownHostContext({
          state: "reauth",
          entry: makeEntry("registered.partner.example"),
          session: makeSession("session.partner.example"),
          decision: {
            ...makeUnknownHostContext().decision,
            requestedEntryHost: "Explicit.Partner.Example",
          },
        })}
      />,
    );
    expect(
      screen
        .getByRole("link", { name: /回 法碧康物業 重新進入/ })
        .getAttribute("href"),
    ).toBe(
      "/embed/yuhe-residence?entryHost=explicit.partner.example&state=handoff",
    );
    expect(
      screen.getByRole("link", { name: "稍後再試" }).getAttribute("href"),
    ).toBe(
      "/embed/yuhe-residence?entryHost=explicit.partner.example&state=fallback",
    );

    rerender(
      <PassengerEmbed
        context={makeUnknownHostContext({
          state: "reauth",
          entry: makeEntry("registered.partner.example"),
          session: makeSession("Session.Partner.Example"),
        })}
      />,
    );
    expect(
      screen
        .getByRole("link", { name: /回 法碧康物業 重新進入/ })
        .getAttribute("href"),
    ).toBe(
      "/embed/yuhe-residence?entryHost=session.partner.example&state=handoff",
    );

    rerender(
      <PassengerEmbed
        context={makeUnknownHostContext({
          state: "reauth",
          entry: makeEntry("Registered.Partner.Example"),
        })}
      />,
    );
    expect(
      screen
        .getByRole("link", { name: /回 法碧康物業 重新進入/ })
        .getAttribute("href"),
    ).toBe(
      "/embed/yuhe-residence?entryHost=registered.partner.example&state=handoff",
    );
  });

  it("omits hidden entryHost input, returnTo entryHost, and fallback entryHost on ConsentScreen when unknown", () => {
    const { container, rerender } = render(
      <PassengerEmbed context={makeUnknownHostContext({ state: "consent" })} />,
    );

    expect(container.querySelector('input[name="entryHost"]')).toBeNull();
    const returnToInput = container.querySelector(
      'input[name="returnTo"]',
    ) as HTMLInputElement;
    expect(returnToInput).not.toBeNull();
    expect(returnToInput.value).toBe(
      "/embed/yuhe-residence?state=handoff&screen=book",
    );
    expect(
      screen.getByRole("link", { name: "暫不使用" }).getAttribute("href"),
    ).toBe("/embed/yuhe-residence?state=fallback");

    rerender(
      <PassengerEmbed
        context={makeUnknownHostContext({
          state: "consent",
          entry: makeEntry("registered.partner.example"),
          session: makeSession("Session.Partner.Example"),
        })}
      />,
    );
    const knownHostInput = container.querySelector(
      'input[name="entryHost"]',
    ) as HTMLInputElement;
    expect(knownHostInput?.value).toBe("session.partner.example");
    const knownReturnTo = container.querySelector(
      'input[name="returnTo"]',
    ) as HTMLInputElement;
    expect(knownReturnTo.value).toBe(
      "/embed/yuhe-residence?entryHost=session.partner.example&state=handoff&screen=book",
    );
    expect(
      screen.getByRole("link", { name: "暫不使用" }).getAttribute("href"),
    ).toBe(
      "/embed/yuhe-residence?entryHost=session.partner.example&state=fallback",
    );
  });

  it("omits entryHost from FallbackScreen return link and HandoffScreen start link when unknown", () => {
    const { rerender } = render(
      <PassengerEmbed
        context={makeUnknownHostContext({ state: "fallback" })}
      />,
    );

    const standaloneLink = screen.getByRole("link", {
      name: "前往獨立叫車網站",
    });
    expect(standaloneLink.getAttribute("target")).toBe("_blank");
    expect(standaloneLink.getAttribute("rel")).toBe("noopener noreferrer");
    expect(
      new URL(standaloneLink.getAttribute("href")!).searchParams.has(
        "ref_entry_host",
      ),
    ).toBe(false);
    expect(
      screen.getByRole("link", { name: "回社區 App" }).getAttribute("href"),
    ).toBe("/embed/yuhe-residence?state=handoff");

    rerender(
      <PassengerEmbed
        context={makeUnknownHostContext({
          state: "fallback",
          entry: makeEntry("localhost:37519"),
        })}
      />,
    );
    expect(
      screen.getByRole("link", { name: "回社區 App" }).getAttribute("href"),
    ).toBe("/embed/yuhe-residence?entryHost=localhost%3A37519&state=handoff");

    rerender(
      <PassengerEmbed context={makeUnknownHostContext({ state: "handoff" })} />,
    );
    expect(
      screen.getByRole("link", { name: "開始叫車" }).getAttribute("href"),
    ).toBe("/embed/yuhe-residence?screen=book&state=handoff");
  });

  it("omits entryHost from demo-bootstrap payload when unknown and preserves valid registered entryHost", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ ok: false }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <PassengerEmbed
        context={makeUnknownHostContext({
          state: "handoff",
          screen: "book",
          requestedScreen: "book",
          session: null,
        })}
      />,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const unknownCallBody = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body ?? "{}"),
    );
    expect(unknownCallBody).toEqual({
      action: "demo-bootstrap",
      entrySlug: "yuhe-residence",
    });
    expect("entryHost" in unknownCallBody).toBe(false);

    cleanup();
    fetchMock.mockClear();
    render(
      <PassengerEmbed
        context={makeUnknownHostContext(
          {
            state: "handoff",
            screen: "book",
            requestedScreen: "book",
            session: null,
          },
          "Localhost:37519",
        )}
      />,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const knownCallBody = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body ?? "{}"),
    );
    expect(knownCallBody).toEqual({
      action: "demo-bootstrap",
      entrySlug: "yuhe-residence",
      entryHost: "localhost:37519",
    });
  });
});
