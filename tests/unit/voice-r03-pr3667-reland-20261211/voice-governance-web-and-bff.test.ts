import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import {
  GET as bffGet,
  PATCH as bffPatch,
  POST as bffPost,
} from "../../../apps/platform-admin-web/app/__drts_api__/[...path]/route";
import {
  PLATFORM_ADMIN_ROUTES,
  PLATFORM_ADMIN_ROUTE_REGISTRY,
  buildRouteContext,
} from "../../../apps/platform-admin-web/components/assistant/route-context";
import { translations } from "../../../apps/platform-admin-web/lib/translations";

const pageSource = readFileSync(
  join(
    process.cwd(),
    "apps/platform-admin-web/app/voice-governance/page.tsx",
  ),
  "utf8",
);
const adminShellSource = readFileSync(
  join(process.cwd(), "apps/platform-admin-web/components/admin-shell.tsx"),
  "utf8",
);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("VOICE-R03-PR3667 Platform Admin /voice-governance UI & Route Context", () => {
  it("registers /voice-governance in route registry, assistant route context, and admin-shell ops nav", () => {
    expect(PLATFORM_ADMIN_ROUTE_REGISTRY["voice-governance"]).toEqual({
      href: "/voice-governance",
    });

    const descriptor = PLATFORM_ADMIN_ROUTES.find(
      (route) => route.routeKey === "voice-governance",
    );
    expect(descriptor).toBeDefined();
    expect(descriptor?.tabs).toEqual([
      "kill-switches",
      "knowledge",
      "lines",
      "retention",
    ]);

    const ctx = buildRouteContext("/voice-governance", undefined, {
      activeTab: "knowledge",
    });
    expect(ctx.routeKey).toBe("voice-governance");
    expect(ctx.activeTab).toBe("knowledge");
    expect(ctx.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining([
        "platform_write_authority",
        "legal_hold_evidence_governance",
        "high_risk_actions_present",
      ]),
    );

    expect(adminShellSource).toContain('key: "voice-governance"');
    expect(adminShellSource).toContain(
      'labelKey: "adminShell.route.voiceGovernance"',
    );
  });

  it("maintains full EN and ZH-TW translation parity for every voiceGovernance key used by the page", () => {
    const usedKeys = Array.from(
      pageSource.matchAll(/\bt\("([^"]+)"/g),
      (m) => m[1]!,
    );
    expect(usedKeys.length).toBeGreaterThan(30);

    const allRequiredKeys = new Set([
      ...usedKeys,
      "adminShell.route.voiceGovernance",
      "assistant.route.voiceGovernance.title",
    ]);

    for (const key of allRequiredKeys) {
      const enVal = translations.en[key as keyof typeof translations.en];
      const zhVal = translations.zh[key as keyof typeof translations.zh];
      expect(enVal, `missing EN translation for ${key}`).toBeTruthy();
      expect(zhVal, `missing ZH-TW translation for ${key}`).toBeTruthy();
    }
  });

  it("uses light canvas theme, exposes only runtime-enforced kill switch scopes, marks read-only surfaces, and sends Idempotency-Key on create commands", () => {
    expect(pageSource).not.toMatch(/dark\s*:\s*true/);
    // Language kill switch has no PBX runtime reader and must not be writable in UI
    expect(pageSource).not.toContain('value="language"');
    expect(pageSource).toContain('t("voiceGovernance.readOnlyBadge")');
    expect(pageSource).toContain('t("voiceGovernance.lines.activeTarget")');
    expect(pageSource).toContain(
      '"/api/admin/voice/governance/kill-switches"',
    );
    expect(pageSource).toContain('"/api/admin/voice/governance/lines"');
    expect(pageSource).toContain('"/api/admin/voice/governance/route-profiles"');
    expect(pageSource).toContain(
      '"/api/admin/voice/governance/resource-scopes"',
    );
    expect(pageSource).toContain('"/api/admin/voice/governance/legal-holds"');
    expect(pageSource).toContain(
      '"/api/admin/voice/governance/retention/sweep"',
    );
    expect(pageSource).toContain('"/api/admin/voice/knowledge/documents"');
    expect(pageSource).toContain(
      '"/api/admin/voice/knowledge/aliases/suggest"',
    );
    expect(pageSource).toContain('"Idempotency-Key"');
  });
});

describe("VOICE-R03-PR3667 Platform Admin BFF proxy (/app/__drts_api__/[...path])", () => {
  it("forwards GET, POST, and PATCH voice governance & knowledge requests to DRTS_API_URL while stripping hop-by-hop headers", async () => {
    vi.stubEnv("DRTS_API_URL", "https://api.drts.internal");
    const fetchMock = vi.fn(
      async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = input instanceof URL ? input.toString() : String(input);
        return new Response(
          JSON.stringify({
            ok: true,
            data: { forwardedUrl: url, method: init?.method },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    // 1. GET kill switches with query params
    const getReq = new NextRequest(
      "https://admin.drts.internal/__drts_api__/api/admin/voice/knowledge/documents?approvalStatus=draft",
      {
        method: "GET",
        headers: {
          authorization: "Bearer test-token",
          cookie: "session=should-be-stripped",
          "x-request-id": "req-bff-1",
        },
      },
    );
    const getRes = await bffGet(getReq, {
      params: Promise.resolve({
        path: ["api", "admin", "voice", "knowledge", "documents"],
      }),
    });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      data: { forwardedUrl: string; method: string };
    };
    expect(getBody.data.forwardedUrl).toBe(
      "https://api.drts.internal/api/admin/voice/knowledge/documents?approvalStatus=draft",
    );
    const firstCallHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
    expect(firstCallHeaders.get("authorization")).toBe("Bearer test-token");
    expect(firstCallHeaders.get("cookie")).toBeNull();

    // 2. POST route profile with Idempotency-Key
    const postReq = new NextRequest(
      "https://admin.drts.internal/__drts_api__/api/admin/voice/governance/route-profiles",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-bff-1",
        },
        body: JSON.stringify({
          profileId: "00000000-0000-4000-8000-000000000001",
          version: 1,
          languages: ["zh-TW"],
        }),
      },
    );
    const postRes = await bffPost(postReq, {
      params: Promise.resolve({
        path: ["api", "admin", "voice", "governance", "route-profiles"],
      }),
    });
    expect(postRes.status).toBe(200);
    const secondCallHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Headers;
    expect(secondCallHeaders.get("idempotency-key")).toBe("idem-bff-1");

    // 3. PATCH line binding toggle
    const patchReq = new NextRequest(
      "https://admin.drts.internal/__drts_api__/api/admin/voice/governance/lines/11111111-1111-4111-8111-111111111111",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      },
    );
    const patchRes = await bffPatch(patchReq, {
      params: Promise.resolve({
        path: [
          "api",
          "admin",
          "voice",
          "governance",
          "lines",
          "11111111-1111-4111-8111-111111111111",
        ],
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      data: { forwardedUrl: string; method: string };
    };
    expect(patchBody.data.method).toBe("PATCH");
    expect(patchBody.data.forwardedUrl).toBe(
      "https://api.drts.internal/api/admin/voice/governance/lines/11111111-1111-4111-8111-111111111111",
    );
  });
});
