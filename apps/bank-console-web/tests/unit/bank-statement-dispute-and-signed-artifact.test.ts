import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import * as contracts from "@drts/contracts";
import * as controlPlaneAuth from "@drts/control-plane-auth";
import * as uiTokens from "@drts/ui-tokens";
import * as uiWeb from "@drts/ui-web";

import { GET as getStatementArtifact } from "../../app/artifacts/statements/[id]/route";
import { POST as reportStatementDispute } from "../../app/statements/[period]/disputes/route";
import { signSessionRole } from "../../lib/session";

vi.mock("server-only", () => ({}));

const APP_ROOT = resolve(__dirname, "../..");

function createBankUiLoader(cookieValues: Map<string, string>) {
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));
  const cache = new Map<string, unknown>();
  const mocks: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "server-only": {},
    "@drts/contracts": contracts,
    "@drts/control-plane-auth": controlPlaneAuth,
    "@drts/ui-tokens": uiTokens,
    "@drts/ui-web": uiWeb,
    "next/headers": {
      cookies: async () => ({
        get: (name: string) => {
          const value = cookieValues.get(name);
          return value ? { value } : undefined;
        },
      }),
    },
    "next/navigation": {
      notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
      },
    },
  };

  function load<T>(targetPath: string): T {
    const file = [targetPath, `${targetPath}.ts`, `${targetPath}.tsx`].find(
      existsSync,
    );
    if (!file) {
      throw new Error(`Missing module: ${targetPath}`);
    }
    if (cache.has(file)) {
      return cache.get(file) as T;
    }
    const mod: { exports: Record<string, unknown> } = { exports: {} };
    cache.set(file, mod.exports);
    const output = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const requireLocal = (id: string): unknown => {
      if (Object.hasOwn(mocks, id)) {
        return mocks[id];
      }
      if (id.endsWith(".css")) {
        return {};
      }
      if (id.startsWith("@/")) {
        return load(resolve(APP_ROOT, id.slice(2)));
      }
      if (id.startsWith(".")) {
        return load(resolve(dirname(file), id));
      }
      return realRequire(id);
    };
    new Function("require", "module", "exports", output)(
      requireLocal,
      mod,
      mod.exports,
    );
    return mod.exports as T;
  }

  return load;
}

function jsonEnvelope<T>(data: T, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeStatementsPayload(options: {
  tenantId: string;
  available?: boolean;
  disputed?: boolean;
}) {
  const available = options.available ?? true;
  const artifactId = `settlement-statement-${options.tenantId}-2026-08`;
  return [
    {
      statement_id: artifactId,
      tenant_id: options.tenantId,
      period: "2026-08",
      status: "published" as const,
      lines: [
        {
          trip_id: `trip_${options.tenantId}_001`,
          completed_at: "2026-08-05T03:00:00Z",
          fare: { amount_minor: 145000, currency: "TWD" },
          subsidised_amount: { amount_minor: 120000, currency: "TWD" },
          paid_amount: { amount_minor: 25000, currency: "TWD" },
          benefit_reference: "BEN-ACME-0001",
          issuer_authorization_ref: "AUTH-ACME-001",
          cardholder_ref_masked: "CH••••11",
          disputed: options.disputed ?? false,
          dispute_issue_id: options.disputed
            ? "recon-partner_sponsor_mismatch-existing"
            : null,
          dispute_status: options.disputed ? "open" : null,
          dispute_summary: options.disputed ? "Existing discrepancy" : null,
        },
        {
          trip_id: `trip_${options.tenantId}_002`,
          completed_at: "2026-08-06T03:00:00Z",
          fare: { amount_minor: 160000, currency: "TWD" },
          subsidised_amount: { amount_minor: 120000, currency: "TWD" },
          paid_amount: { amount_minor: 40000, currency: "TWD" },
          benefit_reference: "BEN-ACME-0002",
          issuer_authorization_ref: "AUTH-ACME-002",
          cardholder_ref_masked: "CH••••22",
          disputed: true,
          dispute_issue_id: "recon-partner_sponsor_mismatch-002",
          dispute_status: "open",
          dispute_summary: "Already flagged for DRTS",
        },
      ],
      totals: {
        trip_count: 2,
        fare_total: { amount_minor: 305000, currency: "TWD" },
        subsidised_total: { amount_minor: 240000, currency: "TWD" },
        paid_total: { amount_minor: 65000, currency: "TWD" },
        issuer_payable: { amount_minor: 240000, currency: "TWD" },
      },
      artifact_ref: {
        artifact_id: artifactId,
        kind: "settlement_statement" as const,
        manifest_hash: "f".repeat(64),
        available,
        content_type: available ? "application/pdf" : null,
        filename: available ? `${artifactId}.pdf` : null,
      },
      generated_at: "2026-08-07T00:00:00Z",
    },
  ];
}

describe("Bank console statement dispute reporting and signed PDF artifact BFF + UI", () => {
  const mockCookieValues = new Map<string, string>();

  beforeEach(() => {
    mockCookieValues.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("POST /statements/[period]/disputes forwards role-scoped IAM headers for bank_finance and bank_program_admin", async () => {
    const capturedCalls: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body: unknown;
    }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
        );
        if (url.hostname === "metadata.google.internal") {
          return new Response("unavailable", { status: 404 });
        }
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
        capturedCalls.push({
          url: url.pathname,
          method: init?.method ?? "GET",
          headers,
          body: parsedBody,
        });
        return jsonEnvelope(
          {
            issue_id: "recon-partner_sponsor_mismatch-abc123",
            statement_id: "settlement-statement-tenant-demo-001-2026-08",
            tenant_id: headers["x-tenant-id"],
            period: "2026-08",
            trip_id: parsedBody.tripId,
            issue_type: "partner_sponsor_mismatch",
            channel_key: "partner_airport",
            status: "open",
            summary: parsedBody.reason,
            benefit_reference: "BEN-ACME-0001",
            issuer_authorization_ref: "AUTH-ACME-001",
            opened_by: headers["x-actor-id"],
            created_at: "2026-08-07T00:00:00Z",
          },
          201,
        );
      }),
    );

    const financeCookie = signSessionRole("bank_finance", "acme");
    const reqFinance = new NextRequest(
      "http://localhost:3000/statements/2026-08/disputes?bank=acme&role=bank_finance",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-bff-001",
          cookie: `drts_bank_console_session=${financeCookie}`,
        },
        body: JSON.stringify({
          tripId: "trip_tenant-demo-001_001",
          reason: "Subsidy mismatch on airport trip",
          detail: "Card tier should cap at TWD 1,000",
        }),
      },
    );

    const resFinance = await reportStatementDispute(reqFinance, {
      params: Promise.resolve({ period: "2026-08" }),
    });
    expect(resFinance.status).toBe(201);
    const jsonFinance = await resFinance.json();
    expect(jsonFinance).toMatchObject({
      ok: true,
      data: {
        issueId: "recon-partner_sponsor_mismatch-abc123",
        tripId: "trip_tenant-demo-001_001",
        status: "open",
        summary: "Subsidy mismatch on airport trip",
      },
    });
    expect(capturedCalls[0]).toMatchObject({
      url: "/api/tenant/settlement-statements/2026-08/disputes",
      method: "POST",
      headers: expect.objectContaining({
        "x-realm": "tenant",
        "x-tenant-id": "tenant-demo-001",
        "x-roles": "tenant_finance_admin",
        "idempotency-key": "idem-bff-001",
      }),
    });
    expect(capturedCalls[0]!.headers["x-scopes"]).toContain(
      "tenant:billing:write",
    );

    const adminCookie = signSessionRole("bank_program_admin", "contoso");
    const reqAdmin = new NextRequest(
      "http://localhost:3000/statements/2026-08/disputes?bank=contoso&role=bank_program_admin",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `drts_bank_console_session=${adminCookie}`,
        },
        body: JSON.stringify({
          tripId: "trip_contoso_001",
          reason: "Incorrect issuer authorization",
        }),
      },
    );
    const resAdmin = await reportStatementDispute(reqAdmin, {
      params: Promise.resolve({ period: "2026-08" }),
    });
    expect(resAdmin.status).toBe(201);
    expect(capturedCalls[1]?.headers).toMatchObject({
      "x-tenant-id": "tenant-contoso-001",
      "x-roles": "tenant_admin",
    });
    expect(capturedCalls[1]!.headers["x-scopes"]).toContain(
      "tenant:billing:write",
    );
  });

  it("POST /statements/[period]/disputes blocks bank_ops_viewer, forged cookies, tampered roles, and cross-bank requests before calling API", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const opsCookie = signSessionRole("bank_ops_viewer", "acme");
    const contosoFinanceCookie = signSessionRole("bank_finance", "contoso");

    const resOps = await reportStatementDispute(
      new NextRequest(
        "http://localhost:3000/statements/2026-08/disputes?bank=acme&role=bank_ops_viewer",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `drts_bank_console_session=${opsCookie}`,
          },
          body: JSON.stringify({ tripId: "trip_1", reason: "No write scope" }),
        },
      ),
      { params: Promise.resolve({ period: "2026-08" }) },
    );
    expect(resOps.status).toBe(403);

    const resCrossBank = await reportStatementDispute(
      new NextRequest(
        "http://localhost:3000/statements/2026-08/disputes?bank=acme&role=bank_finance",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `drts_bank_console_session=${contosoFinanceCookie}`,
          },
          body: JSON.stringify({ tripId: "trip_1", reason: "Cross bank" }),
        },
      ),
      { params: Promise.resolve({ period: "2026-08" }) },
    );
    expect(resCrossBank.status).toBe(403);
    expect((await resCrossBank.json()).error.message).toContain(
      "Tenant scope mismatch",
    );

    const resTampered = await reportStatementDispute(
      new NextRequest(
        "http://localhost:3000/statements/2026-08/disputes?bank=acme&role=bank_finance",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `drts_bank_console_session=${opsCookie}`,
          },
          body: JSON.stringify({ tripId: "trip_1", reason: "Role tamper" }),
        },
      ),
      { params: Promise.resolve({ period: "2026-08" }) },
    );
    expect(resTampered.status).toBe(403);

    const resForged = await reportStatementDispute(
      new NextRequest(
        "http://localhost:3000/statements/2026-08/disputes?bank=acme&role=bank_finance",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: "drts_bank_console_session=bank_finance:acme.forged",
          },
          body: JSON.stringify({ tripId: "trip_1", reason: "Forged" }),
        },
      ),
      { params: Promise.resolve({ period: "2026-08" }) },
    );
    expect(resForged.status).toBe(403);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("GET /artifacts/statements/[id] returns explicit 404 ARTIFACT_UNAVAILABLE when API has no PDF and 502 INVALID_ARTIFACT if API returns non-PDF text", async () => {
    let artifactMode: "not_found" | "plain_text" = "not_found";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
        );
        if (url.hostname === "metadata.google.internal") {
          return new Response("unavailable", { status: 404 });
        }
        if (url.pathname === "/api/tenant/program-usage") {
          return jsonEnvelope({ items: [] });
        }
        if (url.pathname === "/api/tenant/settlement-statements") {
          return jsonEnvelope({
            items: makeStatementsPayload({
              tenantId: "tenant-demo-001",
              available: true,
            }),
          });
        }
        if (
          url.pathname === "/api/tenant/settlement-statements/2026-08/artifact"
        ) {
          if (artifactMode === "not_found") {
            return new Response(
              JSON.stringify({
                error: {
                  code: "SETTLEMENT_STATEMENT_ARTIFACT_NOT_FOUND",
                  message: "No PDF produced for this period.",
                },
              }),
              { status: 404, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("NOT A REAL PDF", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        throw new Error(`Unexpected URL: ${url.pathname}`);
      }),
    );

    const financeCookie = signSessionRole("bank_finance", "acme");

    const resMissing = await getStatementArtifact(
      new NextRequest(
        "http://localhost:3000/artifacts/statements/settlement-statement-tenant-demo-001-2026-08.pdf?bank=acme&role=bank_finance",
        { headers: { cookie: `drts_bank_console_session=${financeCookie}` } },
      ),
      {
        params: Promise.resolve({
          id: "settlement-statement-tenant-demo-001-2026-08.pdf",
        }),
      },
    );
    expect(resMissing.status).toBe(404);
    expect(await resMissing.json()).toMatchObject({
      ok: false,
      error: { code: "ARTIFACT_UNAVAILABLE" },
    });

    artifactMode = "plain_text";
    const resInvalid = await getStatementArtifact(
      new NextRequest(
        "http://localhost:3000/artifacts/statements/settlement-statement-tenant-demo-001-2026-08.pdf?bank=acme&role=bank_finance",
        { headers: { cookie: `drts_bank_console_session=${financeCookie}` } },
      ),
      {
        params: Promise.resolve({
          id: "settlement-statement-tenant-demo-001-2026-08.pdf",
        }),
      },
    );
    expect(resInvalid.status).toBe(502);
    expect(await resInvalid.json()).toMatchObject({
      ok: false,
      error: { code: "INVALID_ARTIFACT" },
    });
  });

  it("renders active dispute buttons for bank_finance, restricted state for bank_ops_viewer, and explicit unavailable artifact status when API reports no file", async () => {
    let availableFlag = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
        );
        if (url.hostname === "metadata.google.internal") {
          return new Response("unavailable", { status: 404 });
        }
        if (url.pathname === "/api/tenant/program-usage") {
          return jsonEnvelope({ items: [] });
        }
        if (url.pathname === "/api/tenant/settlement-statements") {
          return jsonEnvelope({
            items: makeStatementsPayload({
              tenantId: "tenant-demo-001",
              available: availableFlag,
            }),
          });
        }
        throw new Error(`Unexpected URL: ${url.pathname}`);
      }),
    );

    const load = createBankUiLoader(mockCookieValues);
    const StatementDetailPage = load<{
      default: (props: {
        params: Promise<{ period: string }>;
        searchParams: Promise<Record<string, string>>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/statements/[period]/page")).default;
    const StatementsPage = load<{
      default: (props: {
        searchParams: Promise<Record<string, string>>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/statements/page")).default;
    const { StatementDisputeAction } = load<{
      StatementDisputeAction: React.ComponentType<{
        period: string;
        tripId: string;
        bankCode: string;
        role: "bank_finance" | "bank_program_admin" | "bank_ops_viewer";
        locale: "en" | "zh";
        canReportDispute: boolean;
        initialDisputed: boolean;
      }>;
    }>(resolve(APP_ROOT, "app/statements/[period]/dispute-action"));

    mockCookieValues.set(
      "drts_bank_console_session",
      signSessionRole("bank_finance", "acme"),
    );
    const financeHtml = renderToStaticMarkup(
      await StatementDetailPage({
        params: Promise.resolve({ period: "2026-08" }),
        searchParams: Promise.resolve({
          bank: "acme",
          locale: "en",
          role: "bank_finance",
        }),
      }),
    );
    expect(financeHtml).toContain(
      'data-drt-operation="bank-statement-report-dispute"',
    );
    expect(financeHtml).toContain("recon-partner_sponsor_mismatch-002");
    expect(financeHtml).toContain("Download signed artifact");

    mockCookieValues.set(
      "drts_bank_console_session",
      signSessionRole("bank_ops_viewer", "acme"),
    );
    const opsHtml = renderToStaticMarkup(
      await StatementDetailPage({
        params: Promise.resolve({ period: "2026-08" }),
        searchParams: Promise.resolve({
          bank: "acme",
          locale: "en",
          role: "bank_ops_viewer",
        }),
      }),
    );
    expect(opsHtml).not.toContain(
      'data-drt-operation="bank-statement-report-dispute"',
    );
    expect(opsHtml).toContain('data-drt-dispute-state="restricted"');
    expect(opsHtml).toContain("••••••");

    availableFlag = false;
    mockCookieValues.set(
      "drts_bank_console_session",
      signSessionRole("bank_finance", "acme"),
    );
    const unavailableDetailHtml = renderToStaticMarkup(
      await StatementDetailPage({
        params: Promise.resolve({ period: "2026-08" }),
        searchParams: Promise.resolve({
          bank: "acme",
          locale: "en",
          role: "bank_finance",
        }),
      }),
    );
    expect(unavailableDetailHtml).toContain(
      'data-drt-artifact-state="unavailable"',
    );
    expect(unavailableDetailHtml).toContain("Signed artifact unavailable");
    expect(unavailableDetailHtml).not.toContain(
      "/artifacts/statements/settlement-statement-tenant-demo-001-2026-08.pdf",
    );

    const unavailableListHtml = renderToStaticMarkup(
      await StatementsPage({
        searchParams: Promise.resolve({
          bank: "acme",
          locale: "zh",
          role: "bank_finance",
        }),
      }),
    );
    expect(unavailableListHtml).toContain(
      'data-drt-artifact-state="unavailable"',
    );
    expect(unavailableListHtml).toContain("尚未產生簽名檔");
    expect(unavailableListHtml).not.toContain(
      'data-drt-operation="bank-statement-download"',
    );

    const directActionable = renderToStaticMarkup(
      React.createElement(StatementDisputeAction, {
        period: "2026-08",
        tripId: "trip_direct_1",
        bankCode: "acme",
        role: "bank_finance",
        locale: "zh",
        canReportDispute: true,
        initialDisputed: false,
      }),
    );
    expect(directActionable).toContain("<button");
    expect(directActionable).toContain("向 DRTS 提報");
  });
});
