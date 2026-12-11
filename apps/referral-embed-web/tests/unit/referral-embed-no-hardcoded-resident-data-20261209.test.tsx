// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { PartnerChannelEntryRecord } from "@drts/contracts";

vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: ({ children, href, ...props }: any) =>
      React.createElement("a", { href, ...props }, children),
  };
});

const ports = vi.hoisted(() => ({
  entry: vi.fn(),
  session: vi.fn(),
}));

vi.mock("../../node_modules/next/headers.js", () => ({
  headers: async () => new Headers({ host: "partner.example.test" }),
}));
vi.mock("../../lib/embed-api", async (original) => ({
  ...(await original<typeof import("../../lib/embed-api")>()),
  getPartnerEntry: ports.entry,
}));
vi.mock("../../lib/embed-partner-session", async (original) => ({
  ...(await original<typeof import("../../lib/embed-partner-session")>()),
  getReferralEmbedSession: ports.session,
}));

import { resolveEmbedContext } from "../../lib/embed-context";
import { BookScreen } from "../../components/passenger-embed";

const entrySlug = "yuhe-residence";
const entryHost = "partner.example.test";

function entry(): PartnerChannelEntryRecord {
  return {
    partnerId: "partner-001",
    partnerCode: "P1",
    partnerType: "community",
    programId: "program-001",
    programCode: null,
    tenantId: "tenant-001",
    bankCode: null,
    entrySlug,
    displayName: "測試社區",
    businessDispatchSubtype: "referral",
    authMode: "jwt_bearer",
    eligibilityMode: "open",
    entryHost,
    entryPath: null,
    themeAccent: null,
    brandingMetadata: null,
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

function session() {
  return {
    handoffId: "handoff-001",
    partnerEntrySlug: entrySlug,
    entryHost,
    drtsPassengerId: "passenger-001",
    identityActive: true,
    navigationContext: undefined,
    consent: { requiredScopes: [], bundleVersion: null, grantedAt: null },
    identity: {
      actorType: "referral_passenger",
      actorId: "passenger-001",
      realm: "partner",
      authMode: "jwt_bearer",
      roleFamilies: ["partner"],
      roles: ["referral_passenger"],
      scopes: ["partner:book"],
      tenantId: "tenant-001",
      partnerId: "partner-001",
      partnerProgramId: "program-001",
      partnerEntrySlug: entrySlug,
      drtsPassengerId: "passenger-001",
    },
  };
}

describe("resolveEmbedContext gates the fixture ?screen= pages behind demo mode", () => {
  beforeEach(() => {
    vi.stubEnv("REFERRAL_EMBED_SESSION_SECRET", "unit-test-session-secret");
    ports.entry.mockReset().mockResolvedValue(entry());
    ports.session.mockReset().mockResolvedValue(session());
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("falls through to the real active-trip screen for a requested fixture screen outside demo mode", async () => {
    vi.stubEnv("REFERRAL_EMBED_DEMO", "false");
    const context = await resolveEmbedContext({
      entrySlug,
      entryHost,
      screen: "vehicle_change_in_progress",
    });
    // Before the fix, toEmbedScreen() returned the fixture screen value
    // unconditionally, so this would have resolved to the demo trip
    // PT-9F20K7 even outside demo mode.
    expect(context.screen).toBe("trip");
    expect(context.requestedScreen).toBe("vehicle_change_in_progress");
  });

  it("still resolves the requested fixture screen when demo mode is explicitly on", async () => {
    vi.stubEnv("REFERRAL_EMBED_DEMO", "true");
    const context = await resolveEmbedContext({
      entrySlug,
      entryHost,
      screen: "vehicle_change_in_progress",
    });
    expect(context.screen).toBe("vehicle_change_in_progress");
  });

  it("leaves ordinary screens (trip/trips/receipt) unaffected by the demo gate", async () => {
    vi.stubEnv("REFERRAL_EMBED_DEMO", "false");
    const context = await resolveEmbedContext({
      entrySlug,
      entryHost,
      screen: "receipt",
    });
    expect(context.screen).toBe("receipt");
  });
});

describe("the booking form only prefills from a verified session, not a fixture resident", () => {
  let root: Root | undefined;
  afterEach(() => {
    root?.unmount();
    root = undefined;
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  function mount(node: React.ReactNode) {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    flushSync(() => root!.render(node));
    return host;
  }

  function uiContext(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      entry: {
        entrySlug: "unit-entry",
        displayName: "測試社區",
        entryHost: "partner.example.test",
        brandingMetadata: {},
      },
      session: {
        handoffId: "unit-handoff",
        recoveryScope: "unit-scope",
        identityActive: true,
        partnerEntrySlug: "unit-entry",
        entryHost: "partner.example.test",
      },
      state: "handoff",
      screen: "book",
      requestedScreen: "book",
      handoff: { apiKey: null, partnerUserRef: null },
      decision: { requestedEntryHost: "partner.example.test", block: false },
      accent: "#123456",
      strings: {
        appName: "測試社區",
        displayName: "測試社區",
        supportPhone: "0800-000-000",
      },
      issues: [],
      fallbackEntry: null,
      ...overrides,
    };
  }

  function fieldValue(host: HTMLElement, name: string) {
    return host.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value;
  }

  it("starts every field blank for a real verified session with no resident data and no demo flag", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const host = mount(<BookScreen context={uiContext() as never} />);
    expect(fieldValue(host, "passengerName")).toBe("");
    expect(fieldValue(host, "passengerPhone")).toBe("");
    expect(fieldValue(host, "pickupAddress")).toBe("");
    expect(fieldValue(host, "dropoffAddress")).toBe("");
  });

  it("still prefills the fixture resident when demo mode is explicitly enabled", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const host = mount(
      <BookScreen context={uiContext({ demoTrip: true }) as never} />,
    );
    expect(fieldValue(host, "passengerName")).toBe("李采縈");
    expect(fieldValue(host, "passengerPhone")).toBe("0912345820");
    expect(fieldValue(host, "pickupAddress")).toBe("新北市板橋區縣民大道二段7號");
    expect(fieldValue(host, "dropoffAddress")).toBe("臺北市信義區市府路1號");
  });
});
