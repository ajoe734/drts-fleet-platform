import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import TestRenderer, { act } from "react-test-renderer";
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

function createBankUiLoader(
  cookieValues: Map<string, string>,
  reactOverride?: {
    react: typeof React;
    jsxRuntime: typeof jsxRuntime;
  },
) {
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));
  const cache = new Map<string, unknown>();
  const activeReact = reactOverride?.react ?? React;
  const activeJsxRuntime = reactOverride?.jsxRuntime ?? jsxRuntime;
  const mocks: Record<string, unknown> = {
    react: activeReact,
    "react/jsx-runtime": activeJsxRuntime,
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
        benefitReferenceMasked: "BEN-••••-0001",
        issuerAuthorizationRefMasked: "AUTH-••••-001",
      },
    });
    // F1: BFF dispute receipt must never expose raw benefitReference or issuerAuthorizationRef.
    expect(JSON.stringify(jsonFinance)).not.toContain("BEN-ACME-0001");
    expect(JSON.stringify(jsonFinance)).not.toContain("AUTH-ACME-001");
    expect(jsonFinance.data).not.toHaveProperty("benefitReference");
    expect(jsonFinance.data).not.toHaveProperty("issuerAuthorizationRef");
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

  it("F5: redacts financial dispute summary from SSR HTML and client props for bank_ops_viewer while preserving it for bank_finance", async () => {
    const financialSummary = "Expected subsidy TWD 1234.56 instead of TWD 1000";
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
          const payload = makeStatementsPayload({
            tenantId: "tenant-demo-001",
            available: true,
          });
          payload[0]!.lines[1]!.dispute_summary = financialSummary;
          return jsonEnvelope({ items: payload });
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

    // bank_ops_viewer: sees disputed status badge/id, NEVER the financial summary text.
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
    expect(opsHtml).toContain('data-drt-dispute-state="disputed"');
    expect(opsHtml).toContain("recon-partner_sponsor_mismatch-002");
    expect(opsHtml).toContain("••••••");
    expect(opsHtml).not.toContain("1234.56");
    expect(opsHtml).not.toContain("Expected subsidy");

    // bank_finance: authorized to view settlement amounts and dispute summary tooltip.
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
    expect(financeHtml).toContain('data-drt-dispute-state="disputed"');
    expect(financeHtml).toContain(financialSummary);
  });

  it("F6: enforces required X-DRTS-* signature headers and PDF SHA-256 digest integrity on GET /artifacts/statements/[id]", async () => {
    const artifactId = "settlement-statement-tenant-demo-001-2026-08";
    const validPdf = Buffer.from(
      "%PDF-1.4\n% signed statement payload\n%%EOF\n",
      "utf8",
    );
    const validSha256 = createHash("sha256").update(validPdf).digest("hex");
    const validHeaders = (): Record<string, string> => ({
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="${artifactId}.pdf"`,
      "x-drts-artifact-id": artifactId,
      "x-drts-artifact-sha256": validSha256,
      "x-drts-statement-manifest-hash": "f".repeat(64),
      "x-drts-signature-key-id": "phase1-controlled-download-key-v1",
      "x-drts-signature-version": "1",
      "x-drts-signature": "c".repeat(64),
      "x-drts-signed-at": "2026-08-06T00:00:00.000Z",
      "x-drts-expires-at": "2026-08-06T00:15:00.000Z",
    });

    let activeHeaders = validHeaders();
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
          return new Response(validPdf, {
            status: 200,
            headers: activeHeaders,
          });
        }
        throw new Error(`Unexpected URL: ${url.pathname}`);
      }),
    );

    const financeCookie = signSessionRole("bank_finance", "acme");
    const invokeDownload = () =>
      getStatementArtifact(
        new NextRequest(
          `http://localhost:3000/artifacts/statements/${artifactId}.pdf?bank=acme&role=bank_finance`,
          { headers: { cookie: `drts_bank_console_session=${financeCookie}` } },
        ),
        { params: Promise.resolve({ id: `${artifactId}.pdf` }) },
      );

    // 1. Valid signed PDF + matching SHA-256 succeeds (200).
    const okRes = await invokeDownload();
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toBe("application/pdf");
    expect(okRes.headers.get("x-drts-artifact-sha256")).toBe(validSha256);

    // 2. Removing any required X-DRTS-* header fails closed with 502 INVALID_ARTIFACT_SIGNATURE.
    for (const missingHeader of [
      "x-drts-artifact-id",
      "x-drts-artifact-sha256",
      "x-drts-statement-manifest-hash",
      "x-drts-signature-key-id",
      "x-drts-signature-version",
      "x-drts-signature",
      "x-drts-signed-at",
      "x-drts-expires-at",
    ]) {
      activeHeaders = validHeaders();
      delete activeHeaders[missingHeader];
      const missingRes = await invokeDownload();
      expect(missingRes.status).toBe(502);
      expect(await missingRes.json()).toMatchObject({
        ok: false,
        error: { code: "INVALID_ARTIFACT_SIGNATURE" },
      });
    }

    // 3. Mismatched SHA-256 fails closed with 502 ARTIFACT_DIGEST_MISMATCH.
    activeHeaders = validHeaders();
    activeHeaders["x-drts-artifact-sha256"] = "0".repeat(64);
    const badDigestRes = await invokeDownload();
    expect(badDigestRes.status).toBe(502);
    expect(await badDigestRes.json()).toMatchObject({
      ok: false,
      error: { code: "ARTIFACT_DIGEST_MISMATCH" },
    });

    // 4. Mismatched manifest hash fails closed with 502 ARTIFACT_MANIFEST_MISMATCH.
    activeHeaders = validHeaders();
    activeHeaders["x-drts-statement-manifest-hash"] = "1".repeat(64);
    const badManifestRes = await invokeDownload();
    expect(badManifestRes.status).toBe(502);
    expect(await badManifestRes.json()).toMatchObject({
      ok: false,
      error: { code: "ARTIFACT_MANIFEST_MISMATCH" },
    });
  });

  it("F7: rejects empty/null 201 receipts in both BFF POST and StatementDisputeAction UI", async () => {
    (
      globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const rtrRequire = createRequire(require.resolve("react-test-renderer"));
    const rtrReact = rtrRequire("react") as typeof React;
    const rtrJsxRuntime = rtrRequire("react/jsx-runtime") as typeof jsxRuntime;
    const load = createBankUiLoader(mockCookieValues, {
      react: rtrReact,
      jsxRuntime: rtrJsxRuntime,
    });
    const { StatementDisputeAction } = load<{
      StatementDisputeAction: React.ComponentType<{
        period: string;
        tripId: string;
        bankCode: string;
        role: "bank_finance" | "bank_program_admin" | "bank_ops_viewer";
        locale: "en" | "zh";
        canReportDispute: boolean;
        canViewSummary?: boolean;
        initialDisputed: boolean;
        initialIssueId?: string | null;
        initialSummary?: string | null;
      }>;
    }>(resolve(APP_ROOT, "app/statements/[period]/dispute-action"));

    const financeCookie = signSessionRole("bank_finance", "acme");

    // F7 BFF check: upstream 201 { data: null } must fail with 502 INVALID_UPSTREAM_RESPONSE.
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
        return new Response(JSON.stringify({ data: null }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const bffNullRes = await reportStatementDispute(
      new NextRequest(
        "http://localhost:3000/statements/2026-08/disputes?bank=acme&role=bank_finance",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `drts_bank_console_session=${financeCookie}`,
          },
          body: JSON.stringify({
            tripId: "trip_null_check",
            reason: "Null receipt test",
          }),
        },
      ),
      { params: Promise.resolve({ period: "2026-08" }) },
    );
    expect(bffNullRes.status).toBe(502);
    expect(await bffNullRes.json()).toMatchObject({
      ok: false,
      error: { code: "INVALID_UPSTREAM_RESPONSE" },
    });

    // F7 UI check: 201 { ok: true, data: null } must NOT mark the line disputed.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, data: null }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    let nullTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      nullTree = TestRenderer.create(
        rtrReact.createElement(StatementDisputeAction, {
          period: "2026-08",
          tripId: "trip_ui_null",
          bankCode: "acme",
          role: "bank_finance",
          locale: "en",
          canReportDispute: true,
          initialDisputed: false,
        }),
      );
    });
    await act(async () => {
      nullTree.root
        .findByProps({ "data-drt-operation": "bank-statement-report-dispute" })
        .props.onClick();
    });
    await act(async () => {
      nullTree.root
        .findByProps({ name: "reason" })
        .props.onChange({ target: { value: "Null receipt UI check" } });
    });
    await act(async () => {
      await nullTree.root
        .findByType("form")
        .props.onSubmit({ preventDefault: () => undefined });
    });
    expect(
      nullTree.root.findAllByProps({ "data-drt-dispute-state": "disputed" }),
    ).toHaveLength(0);
    expect(nullTree.root.findByProps({ role: "alert" }).children.join("")).toContain(
      "Dispute submission failed",
    );
    await act(async () => {
      nullTree.unmount();
    });
  });

  it("F3: uses per-attempt idempotency keys (reusing on retry, rotating after resolution for both same and different reasons)", async () => {
    (
      globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const rtrRequire = createRequire(require.resolve("react-test-renderer"));
    const rtrReact = rtrRequire("react") as typeof React;
    const rtrJsxRuntime = rtrRequire("react/jsx-runtime") as typeof jsxRuntime;
    const load = createBankUiLoader(mockCookieValues, {
      react: rtrReact,
      jsxRuntime: rtrJsxRuntime,
    });
    const { StatementDisputeAction } = load<{
      StatementDisputeAction: React.ComponentType<{
        period: string;
        tripId: string;
        bankCode: string;
        role: "bank_finance" | "bank_program_admin" | "bank_ops_viewer";
        locale: "en" | "zh";
        canReportDispute: boolean;
        canViewSummary?: boolean;
        initialDisputed: boolean;
        initialIssueId?: string | null;
        initialSummary?: string | null;
      }>;
    }>(resolve(APP_ROOT, "app/statements/[period]/dispute-action"));

    const financeCookie = signSessionRole("bank_finance", "acme");

    // F3 interactive flow wired to real BFF POST + idempotent API state machine:
    // 1) Initial submit -> creates issue #1
    // 2) Simulated transient client error after server accepted -> retry reuses SAME Idempotency-Key and replays
    // 3) Resolve issue #1 -> reload (remount) -> re-submit SAME reason -> new Idempotency-Key creates issue #2
    // 4) Resolve issue #2 -> reload -> re-submit DIFFERENT reason -> creates issue #3 (no 409 IDEMPOTENCY_KEY_REUSED)
    const idempotencyStore = new Map<
      string,
      { payloadJson: string; receipt: Record<string, unknown> }
    >();
    let activeIssue: { issueId: string; status: "open" | "resolved" } | null =
      null;
    let issueSeq = 0;
    const observedKeys: string[] = [];
    let dropNextClientResponseOnce = false;

    const apiFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      // Browser -> BFF POST /statements/:period/disputes
      if (rawUrl.startsWith("/statements/")) {
        const headers = new Headers(init?.headers as HeadersInit | undefined);
        headers.set("cookie", `drts_bank_console_session=${financeCookie}`);
        const key = headers.get("idempotency-key") ?? "";
        observedKeys.push(key);
        const bffRes = await reportStatementDispute(
          new NextRequest(`http://localhost:3000${rawUrl}`, {
            method: "POST",
            headers,
            body: init?.body as string,
          }),
          { params: Promise.resolve({ period: "2026-08" }) },
        );
        if (dropNextClientResponseOnce) {
          dropNextClientResponseOnce = false;
          throw new Error("Simulated transient network drop after server write");
        }
        return bffRes;
      }

      const url = new URL(rawUrl);
      if (url.hostname === "metadata.google.internal") {
        return new Response("unavailable", { status: 404 });
      }
      if (
        url.pathname === "/api/tenant/settlement-statements/2026-08/disputes"
      ) {
        const reqHeaders = (init?.headers ?? {}) as Record<string, string>;
        const idemKey = reqHeaders["idempotency-key"] ?? "";
        const bodyText = String(init?.body ?? "{}");
        const parsed = JSON.parse(bodyText) as {
          tripId: string;
          reason: string;
          detail?: string;
        };
        const canonicalPayload = JSON.stringify({
          tripId: parsed.tripId,
          reason: parsed.reason,
          detail: parsed.detail ?? null,
        });

        if (idemKey) {
          const cached = idempotencyStore.get(idemKey);
          if (cached) {
            if (cached.payloadJson !== canonicalPayload) {
              return new Response(
                JSON.stringify({
                  error: {
                    code: "IDEMPOTENCY_KEY_REUSED",
                    message: "Idempotency key reused with different payload.",
                  },
                }),
                { status: 409, headers: { "content-type": "application/json" } },
              );
            }
            return jsonEnvelope(cached.receipt, 201);
          }
        }

        if (activeIssue && activeIssue.status !== "resolved") {
          return new Response(
            JSON.stringify({
              error: {
                code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN",
                message: "An active dispute is already open.",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }

        issueSeq += 1;
        const issueId = `recon-partner_sponsor_mismatch-f3-${issueSeq}`;
        activeIssue = { issueId, status: "open" };
        const receipt = {
          issueId,
          statementId: "settlement-statement-tenant-demo-001-2026-08",
          tenantId: reqHeaders["x-tenant-id"],
          period: "2026-08",
          tripId: parsed.tripId,
          issueType: "partner_sponsor_mismatch",
          channelKey: "partner_airport",
          status: "open",
          summary: parsed.reason,
          benefitReferenceMasked: "BEN-...01",
          issuerAuthorizationRefMasked: "AUTH...01",
          openedBy: reqHeaders["x-actor-id"],
          createdAt: "2026-08-07T00:00:00Z",
        };
        if (idemKey) {
          idempotencyStore.set(idemKey, {
            payloadJson: canonicalPayload,
            receipt,
          });
        }
        return jsonEnvelope(receipt, 201);
      }

      throw new Error(`Unexpected URL in F3 test: ${rawUrl}`);
    };

    vi.stubGlobal("fetch", vi.fn(apiFetch));

    // Attempt 1: first submit drops response after server persisted, retry reuses exact same key -> replays issue #1.
    dropNextClientResponseOnce = true;
    let tree1!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree1 = TestRenderer.create(
        rtrReact.createElement(StatementDisputeAction, {
          period: "2026-08",
          tripId: "trip_f3_001",
          bankCode: "acme",
          role: "bank_finance",
          locale: "en",
          canReportDispute: true,
          initialDisputed: false,
        }),
      );
    });
    await act(async () => {
      tree1.root
        .findByProps({ "data-drt-operation": "bank-statement-report-dispute" })
        .props.onClick();
    });
    await act(async () => {
      tree1.root
        .findByProps({ name: "reason" })
        .props.onChange({ target: { value: "Subsidy mismatch on airport trip" } });
    });
    await act(async () => {
      await tree1.root
        .findByType("form")
        .props.onSubmit({ preventDefault: () => undefined });
    });
    expect(tree1.root.findByProps({ role: "alert" }).children.join("")).toContain(
      "Simulated transient network drop",
    );
    // Retry the exact same submission attempt without changing form fields.
    await act(async () => {
      await tree1.root
        .findByType("form")
        .props.onSubmit({ preventDefault: () => undefined });
    });
    expect(observedKeys).toHaveLength(2);
    expect(observedKeys[0]).toBe(observedKeys[1]);
    expect(issueSeq).toBe(1);
    expect(
      tree1.root.findByProps({ "data-drt-dispute-state": "disputed" }),
    ).toBeDefined();
    expect(
      JSON.stringify(tree1.toJSON()),
    ).toContain("recon-partner_sponsor_mismatch-f3-1");
    await act(async () => {
      tree1.unmount();
    });

    // Resolve issue #1, reload component, re-submit the EXACT SAME reason -> fresh key creates issue #2!
    activeIssue!.status = "resolved";
    let tree2!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree2 = TestRenderer.create(
        rtrReact.createElement(StatementDisputeAction, {
          period: "2026-08",
          tripId: "trip_f3_001",
          bankCode: "acme",
          role: "bank_finance",
          locale: "en",
          canReportDispute: true,
          initialDisputed: false,
        }),
      );
    });
    await act(async () => {
      tree2.root
        .findByProps({ "data-drt-operation": "bank-statement-report-dispute" })
        .props.onClick();
    });
    await act(async () => {
      tree2.root
        .findByProps({ name: "reason" })
        .props.onChange({ target: { value: "Subsidy mismatch on airport trip" } });
    });
    await act(async () => {
      await tree2.root
        .findByType("form")
        .props.onSubmit({ preventDefault: () => undefined });
    });
    expect(observedKeys).toHaveLength(3);
    expect(observedKeys[2]).not.toBe(observedKeys[0]);
    expect(issueSeq).toBe(2);
    expect(activeIssue!.issueId).toBe("recon-partner_sponsor_mismatch-f3-2");
    expect(activeIssue!.status).toBe("open");
    expect(JSON.stringify(tree2.toJSON())).toContain(
      "recon-partner_sponsor_mismatch-f3-2",
    );
    await act(async () => {
      tree2.unmount();
    });

    // Resolve issue #2, reload component, re-submit a DIFFERENT reason -> fresh key creates issue #3 (no 409).
    activeIssue!.status = "resolved";
    let tree3!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree3 = TestRenderer.create(
        rtrReact.createElement(StatementDisputeAction, {
          period: "2026-08",
          tripId: "trip_f3_001",
          bankCode: "acme",
          role: "bank_finance",
          locale: "en",
          canReportDispute: true,
          initialDisputed: false,
        }),
      );
    });
    await act(async () => {
      tree3.root
        .findByProps({ "data-drt-operation": "bank-statement-report-dispute" })
        .props.onClick();
    });
    await act(async () => {
      tree3.root
        .findByProps({ name: "reason" })
        .props.onChange({ target: { value: "Different follow-up discrepancy" } });
    });
    await act(async () => {
      await tree3.root
        .findByType("form")
        .props.onSubmit({ preventDefault: () => undefined });
    });
    expect(observedKeys).toHaveLength(4);
    expect(new Set([observedKeys[0], observedKeys[2], observedKeys[3]]).size).toBe(
      3,
    );
    expect(issueSeq).toBe(3);
    expect(JSON.stringify(tree3.toJSON())).toContain(
      "recon-partner_sponsor_mismatch-f3-3",
    );
    await act(async () => {
      tree3.unmount();
    });
  });
});
