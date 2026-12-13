import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import * as contracts from "@drts/contracts";
import * as controlPlaneAuth from "@drts/control-plane-auth";
import * as uiTokens from "@drts/ui-tokens";
import * as uiWeb from "@drts/ui-web";

import { GET as getStatementArtifact } from "../../app/artifacts/statements/[id]/route";
import { POST as reportStatementDispute } from "../../app/statements/[period]/disputes/route";
import { mapStatementsFromApi } from "../../lib/bank-dev-read-models";
import { signSessionRole } from "../../lib/session";
import {
  downloadArtifact,
  liveSigningGatePassed,
  runIndependentBankVerifier,
} from "../../../../tests/e2e/system-remediation/sr-live-doc-001/live-document-runner";

vi.mock("server-only", () => ({}));

const APP_ROOT = resolve(__dirname, "../..");

interface MountedDomHarness {
  container: HTMLElement;
  dom: JSDOM;
  setInputValue: (name: string, value: string) => Promise<void>;
  click: (selector: string) => Promise<void>;
  submitForm: () => Promise<void>;
  unmount: () => Promise<void>;
}

async function mountInJsdom(
  element: React.ReactElement,
): Promise<MountedDomHarness> {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost:3000/statements/2026-08",
  });
  const priorGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    Event: globalThis.Event,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: (
      globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.defineProperty(globalThis, "window", {
    value: dom.window,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: dom.window.document,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    value: dom.window.HTMLElement,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "HTMLInputElement", {
    value: dom.window.HTMLInputElement,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "Event", {
    value: dom.window.Event,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "Node", {
    value: dom.window.Node,
    configurable: true,
    writable: true,
  });
  (
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  let root!: Root;
  await React.act(async () => {
    root = createRoot(container);
    root.render(element);
  });

  return {
    container,
    dom,
    async click(selector: string) {
      const target = container.querySelector<HTMLElement>(selector);
      if (!target) {
        throw new Error(`Element not found for selector: ${selector}`);
      }
      await React.act(async () => {
        target.click();
      });
    },
    async setInputValue(name: string, value: string) {
      const input = container.querySelector<HTMLInputElement>(
        `input[name="${name}"]`,
      );
      if (!input) {
        throw new Error(`Input not found: ${name}`);
      }
      const setter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )?.set;
      await React.act(async () => {
        setter?.call(input, value);
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      });
    },
    async submitForm() {
      const form = container.querySelector<HTMLFormElement>("form");
      if (!form) {
        throw new Error("Form element not found");
      }
      await React.act(async () => {
        form.dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
      });
    },
    async unmount() {
      await React.act(async () => {
        root.unmount();
      });
      dom.window.close();
      Object.defineProperty(globalThis, "window", {
        value: priorGlobals.window,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: priorGlobals.document,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "HTMLElement", {
        value: priorGlobals.HTMLElement,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "HTMLInputElement", {
        value: priorGlobals.HTMLInputElement,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "Event", {
        value: priorGlobals.Event,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "Node", {
        value: priorGlobals.Node,
        configurable: true,
        writable: true,
      });
      (
        globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = priorGlobals.IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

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
    vi.unstubAllEnvs();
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
            statement_id: `settlement-statement-${headers["x-tenant-id"]}-2026-08`,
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
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    vi.stubEnv(
      "BANK_ARTIFACT_SIGNING_PRIVATE_KEY",
      privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    vi.stubEnv("BANK_ARTIFACT_SIGNING_KEY_ID", "offline-pdf");
    const artifactId = "settlement-statement-tenant-demo-001-2026-08";
    const validPdf = Buffer.from(
      "%PDF-1.4\r\n%\xff\xd8\x00\x80\n% signed statement payload\n%%EOF\n",
      "latin1",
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
      "x-drts-pdf-signature": "untrusted-upstream-value",
      "x-drts-pdf-public-key": "untrusted-upstream-key",
      "x-drts-signed-at": new Date(Date.now() - 60_000).toISOString(),
      "x-drts-expires-at": new Date(Date.now() + 15 * 60_000).toISOString(),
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
    expect(okRes.headers.get("x-drts-signature")).toBe("c".repeat(64));
    expect(okRes.headers.get("x-drts-statement-manifest-hash")).toBe(
      "f".repeat(64),
    );
    const download = await downloadArtifact(
      "https://offline.invalid/statement.pdf",
      {},
      async () => okRes,
    );
    const delivered = download.bytes!;
    expect(delivered).toEqual(validPdf);
    expect(okRes.headers.get("x-drts-pdf-signature-version")).toBe("1");
    expect(okRes.headers.get("x-drts-pdf-signature-status")).toBe("SIGNED");
    expect(okRes.headers.get("x-drts-pdf-signature-algorithm")).toBe(
      "RSASSA-PKCS1-v1_5-SHA256",
    );
    expect(okRes.headers.get("x-drts-pdf-signature-key-id")).toBe(
      "offline-pdf",
    );
    expect(okRes.headers.has("x-drts-pdf-public-key")).toBe(false);
    expect(
      verify(
        "sha256",
        delivered,
        publicKey,
        Buffer.from(okRes.headers.get("x-drts-pdf-signature")!, "base64"),
      ),
    ).toBe(true);
    const verified = runIndependentBankVerifier({
      verifierScriptPath: resolve(
        APP_ROOT,
        "../../tests/unit/system-remediation/sr-bank-003/verify_artifact.py",
      ),
      artifactBytes: delivered,
      pdfManifest: download.pdfManifest,
      publicKeyPem: publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
    });
    expect(liveSigningGatePassed(verified), verified.stderr).toBe(true);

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
      expect(missingRes.headers.has("x-drts-pdf-signature")).toBe(false);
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
    expect(badDigestRes.headers.has("x-drts-pdf-signature")).toBe(false);
    expect(await badDigestRes.json()).toMatchObject({
      ok: false,
      error: { code: "ARTIFACT_DIGEST_MISMATCH" },
    });

    // 4. Mismatched manifest hash fails closed with 502 ARTIFACT_MANIFEST_MISMATCH.
    activeHeaders = validHeaders();
    activeHeaders["x-drts-statement-manifest-hash"] = "1".repeat(64);
    const badManifestRes = await invokeDownload();
    expect(badManifestRes.status).toBe(502);
    expect(badManifestRes.headers.has("x-drts-pdf-signature")).toBe(false);
    expect(await badManifestRes.json()).toMatchObject({
      ok: false,
      error: { code: "ARTIFACT_MANIFEST_MISMATCH" },
    });
  });

  it("F7: rejects empty/null 201 receipts in both BFF POST and StatementDisputeAction UI", async () => {
    const load = createBankUiLoader(mockCookieValues);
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
    const mounted = await mountInJsdom(
      React.createElement(StatementDisputeAction, {
        period: "2026-08",
        tripId: "trip_ui_null",
        bankCode: "acme",
        role: "bank_finance",
        locale: "en",
        canReportDispute: true,
        initialDisputed: false,
      }),
    );
    try {
      await mounted.click('[data-drt-operation="bank-statement-report-dispute"]');
      await mounted.setInputValue("reason", "Null receipt UI check");
      await mounted.submitForm();
      expect(
        mounted.container.querySelector('[data-drt-dispute-state="disputed"]'),
      ).toBeNull();
      expect(
        mounted.container.querySelector('[role="alert"]')?.textContent ?? "",
      ).toContain("Dispute submission failed");
    } finally {
      await mounted.unmount();
    }
  });

  it("F3: uses per-attempt idempotency keys (reusing on retry, rotating after resolution for both same and different reasons)", async () => {
    const load = createBankUiLoader(mockCookieValues);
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
    const dom1 = await mountInJsdom(
      React.createElement(StatementDisputeAction, {
        period: "2026-08",
        tripId: "trip_f3_001",
        bankCode: "acme",
        role: "bank_finance",
        locale: "en",
        canReportDispute: true,
        initialDisputed: false,
      }),
    );
    try {
      await dom1.click('[data-drt-operation="bank-statement-report-dispute"]');
      await dom1.setInputValue("reason", "Subsidy mismatch on airport trip");
      await dom1.submitForm();
      expect(
        dom1.container.querySelector('[role="alert"]')?.textContent ?? "",
      ).toContain("Simulated transient network drop");
      // Retry the exact same submission attempt without changing form fields.
      await dom1.submitForm();
      expect(observedKeys).toHaveLength(2);
      expect(observedKeys[0]).toBe(observedKeys[1]);
      expect(issueSeq).toBe(1);
      expect(
        dom1.container.querySelector('[data-drt-dispute-state="disputed"]'),
      ).not.toBeNull();
      expect(dom1.container.textContent).toContain(
        "recon-partner_sponsor_mismatch-f3-1",
      );
    } finally {
      await dom1.unmount();
    }

    // Resolve issue #1, reload component, re-submit the EXACT SAME reason -> fresh key creates issue #2!
    activeIssue!.status = "resolved";
    const dom2 = await mountInJsdom(
      React.createElement(StatementDisputeAction, {
        period: "2026-08",
        tripId: "trip_f3_001",
        bankCode: "acme",
        role: "bank_finance",
        locale: "en",
        canReportDispute: true,
        initialDisputed: false,
      }),
    );
    try {
      await dom2.click('[data-drt-operation="bank-statement-report-dispute"]');
      await dom2.setInputValue("reason", "Subsidy mismatch on airport trip");
      await dom2.submitForm();
      expect(observedKeys).toHaveLength(3);
      expect(observedKeys[2]).not.toBe(observedKeys[0]);
      expect(issueSeq).toBe(2);
      expect(activeIssue!.issueId).toBe("recon-partner_sponsor_mismatch-f3-2");
      expect(activeIssue!.status).toBe("open");
      expect(dom2.container.textContent).toContain(
        "recon-partner_sponsor_mismatch-f3-2",
      );
    } finally {
      await dom2.unmount();
    }

    // Resolve issue #2, reload component, re-submit a DIFFERENT reason -> fresh key creates issue #3 (no 409).
    activeIssue!.status = "resolved";
    const dom3 = await mountInJsdom(
      React.createElement(StatementDisputeAction, {
        period: "2026-08",
        tripId: "trip_f3_001",
        bankCode: "acme",
        role: "bank_finance",
        locale: "en",
        canReportDispute: true,
        initialDisputed: false,
      }),
    );
    try {
      await dom3.click('[data-drt-operation="bank-statement-report-dispute"]');
      await dom3.setInputValue("reason", "Different follow-up discrepancy");
      await dom3.submitForm();
      expect(observedKeys).toHaveLength(4);
      expect(
        new Set([observedKeys[0], observedKeys[2], observedKeys[3]]).size,
      ).toBe(3);
      expect(issueSeq).toBe(3);
      expect(dom3.container.textContent).toContain(
        "recon-partner_sponsor_mismatch-f3-3",
      );
    } finally {
      await dom3.unmount();
    }
  });

  it("R2.1: derives SSR statement tenant from verified session (same bank, omitted bank for non-default bank, and rejects conflicting bank before reading)", async () => {
    const acmeSecretSummary = "Expected subsidy TWD 1234.56";
    const acmeIssueId = "recon-partner_sponsor_mismatch-acme-r21";
    const contosoIssueId = "recon-partner_sponsor_mismatch-contoso-r21";
    const observedTenants: string[] = [];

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
        const tenantId = headers["x-tenant-id"] ?? "";
        observedTenants.push(tenantId);

        if (url.pathname === "/api/tenant/settlement-statements") {
          if (tenantId === "tenant-demo-001") {
            const items = makeStatementsPayload({
              tenantId: "tenant-demo-001",
              available: true,
              disputed: true,
            });
            items[0]!.lines[0]!.dispute_issue_id = acmeIssueId;
            items[0]!.lines[0]!.dispute_summary = acmeSecretSummary;
            return jsonEnvelope({ items });
          }
          if (tenantId === "tenant-contoso-001") {
            const items = makeStatementsPayload({
              tenantId: "tenant-contoso-001",
              available: true,
              disputed: true,
            });
            items[0]!.lines[0]!.dispute_issue_id = contosoIssueId;
            items[0]!.lines[0]!.dispute_summary = "Contoso own dispute";
            return jsonEnvelope({ items });
          }
          return jsonEnvelope({ items: [] });
        }
        return jsonEnvelope({ items: [] });
      }),
    );

    const load = createBankUiLoader(mockCookieValues);
    const StatementDetailPage = load<{
      default: (props: {
        params: Promise<{ period: string }>;
        searchParams?: Promise<Record<string, string | string[] | undefined>>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/statements/[period]/page")).default;
    const StatementsPage = load<{
      default: (props: {
        searchParams?: Promise<Record<string, string | string[] | undefined>>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/statements/page")).default;

    // 1. Same bank (ACME finance with ?bank=acme): sends tenant-demo-001 and renders ACME dispute.
    observedTenants.length = 0;
    mockCookieValues.set(
      "drts_bank_console_session",
      signSessionRole("bank_finance", "acme"),
    );
    const acmeDetailHtml = renderToStaticMarkup(
      await StatementDetailPage({
        params: Promise.resolve({ period: "2026-08" }),
        searchParams: Promise.resolve({ bank: "acme", locale: "en" }),
      }),
    );
    expect(observedTenants.length).toBeGreaterThan(0);
    expect([...new Set(observedTenants)]).toEqual(["tenant-demo-001"]);
    expect(acmeDetailHtml).toContain(acmeIssueId);
    expect(acmeDetailHtml).toContain(acmeSecretSummary);

    // 2. Non-default bank (Contoso finance) OMITTING ?bank on BOTH detail & list:
    //    MUST send tenant-contoso-001 and NEVER fall back to ACME or leak ACME dispute.
    observedTenants.length = 0;
    mockCookieValues.set(
      "drts_bank_console_session",
      signSessionRole("bank_finance", "contoso"),
    );
    const contosoOmittedDetailHtml = renderToStaticMarkup(
      await StatementDetailPage({
        params: Promise.resolve({ period: "2026-08" }),
        searchParams: Promise.resolve({ locale: "en" }),
      }),
    );
    expect(observedTenants.length).toBeGreaterThan(0);
    expect([...new Set(observedTenants)]).toEqual(["tenant-contoso-001"]);
    expect(contosoOmittedDetailHtml).toContain(contosoIssueId);
    expect(contosoOmittedDetailHtml).not.toContain(acmeIssueId);
    expect(contosoOmittedDetailHtml).not.toContain("1234.56");
    expect(contosoOmittedDetailHtml).not.toContain("tenant-demo-001");

    observedTenants.length = 0;
    const contosoOmittedListHtml = renderToStaticMarkup(
      await StatementsPage({
        searchParams: Promise.resolve({ locale: "en" }),
      }),
    );
    expect(observedTenants.length).toBeGreaterThan(0);
    expect([...new Set(observedTenants)]).toEqual(["tenant-contoso-001"]);
    expect(contosoOmittedListHtml).toContain(
      "settlement-statement-tenant-contoso-001-2026-08",
    );
    expect(contosoOmittedListHtml).not.toContain("tenant-demo-001");

    // 3. Conflicting ?bank=acme with Contoso session on BOTH detail & list:
    //    MUST reject BEFORE calling upstream API (zero fetches) and render permission-denied.
    observedTenants.length = 0;
    const conflictDetailHtml = renderToStaticMarkup(
      await StatementDetailPage({
        params: Promise.resolve({ period: "2026-08" }),
        searchParams: Promise.resolve({ bank: "acme", locale: "en" }),
      }),
    );
    expect(observedTenants).toEqual([]);
    expect(conflictDetailHtml).toContain(
      'data-drt-access-state="permission-denied"',
    );
    expect(conflictDetailHtml).not.toContain(acmeIssueId);
    expect(conflictDetailHtml).not.toContain("1234.56");

    observedTenants.length = 0;
    const conflictListHtml = renderToStaticMarkup(
      await StatementsPage({
        searchParams: Promise.resolve({ bank: "acme", locale: "en" }),
      }),
    );
    expect(observedTenants).toEqual([]);
    expect(conflictListHtml).toContain(
      'data-drt-access-state="permission-denied"',
    );
    expect(conflictListHtml).not.toContain("tenant-demo-001");
  });

  it("R2.4: separates billing due status from artifact signature expiry, rejects expired signatures with 410, unavailable with 404, and partial IDs with 404", async () => {
    const artifactId = "settlement-statement-tenant-demo-001-2026-08";
    const validPdf = Buffer.from(
      "%PDF-1.4\n% R2.4 signed artifact payload\n%%EOF\n",
      "utf8",
    );
    const validSha256 = createHash("sha256").update(validPdf).digest("hex");

    // 1. Billing status "due" without expired signature is NOT artifactExpired.
    const mappedDue = mapStatementsFromApi(
      [
        {
          statement_id: artifactId,
          period: "2026-08",
          status: "due",
          artifact_ref: {
            artifact_id: artifactId,
            manifest_hash: "f".repeat(64),
            available: true,
            content_type: "application/pdf",
            filename: `${artifactId}.pdf`,
          },
          lines: [{ trip_id: "trip_due_001" }],
        },
      ],
      "Test Program",
    );
    expect(mappedDue[0]!.status).toBe("due");
    expect(mappedDue[0]!.artifactExpired).toBe(false);

    // Explicitly expired artifact_ref metadata IS artifactExpired.
    const mappedExpired = mapStatementsFromApi(
      [
        {
          statement_id: artifactId,
          period: "2026-08",
          status: "published",
          artifact_ref: {
            artifact_id: artifactId,
            manifest_hash: "f".repeat(64),
            available: true,
            content_type: "application/pdf",
            filename: `${artifactId}.pdf`,
            expires_at: new Date(Date.now() - 1000).toISOString(),
          },
          lines: [{ trip_id: "trip_exp_001" }],
        },
      ],
      "Test Program",
    );
    expect(mappedExpired[0]!.artifactExpired).toBe(true);

    const statementStatus: "due" | "published" = "due";
    let artifactAvailable = true;
    let metadataExpiresAt: string | undefined;
    let headerSignedAt = new Date(Date.now() - 60_000).toISOString();
    let headerExpiresAt = new Date(Date.now() + 15 * 60_000).toISOString();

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
          const items = makeStatementsPayload({
            tenantId: "tenant-demo-001",
            available: artifactAvailable,
          });
          items[0]!.status = statementStatus as "published";
          if (metadataExpiresAt) {
            (
              items[0]!.artifact_ref as Record<string, unknown>
            ).expires_at = metadataExpiresAt;
          }
          return jsonEnvelope({ items });
        }
        if (
          url.pathname === "/api/tenant/settlement-statements/2026-08/artifact"
        ) {
          return new Response(validPdf, {
            status: 200,
            headers: {
              "content-type": "application/pdf",
              "content-disposition": `attachment; filename="${artifactId}.pdf"`,
              "x-drts-artifact-id": artifactId,
              "x-drts-artifact-sha256": validSha256,
              "x-drts-statement-manifest-hash": "f".repeat(64),
              "x-drts-signature-key-id": "phase1-controlled-download-key-v1",
              "x-drts-signature-version": "1",
              "x-drts-signature": "c".repeat(64),
              "x-drts-signed-at": headerSignedAt,
              "x-drts-expires-at": headerExpiresAt,
            },
          });
        }
        throw new Error(`Unexpected URL in R2.4 test: ${url.pathname}`);
      }),
    );

    const financeCookie = signSessionRole("bank_finance", "acme");
    mockCookieValues.set("drts_bank_console_session", financeCookie);
    const load = createBankUiLoader(mockCookieValues);
    const StatementDetailPage = load<{
      default: (props: {
        params: Promise<{ period: string }>;
        searchParams?: Promise<Record<string, string | string[] | undefined>>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/statements/[period]/page")).default;

    // 2. Due statement with valid signature renders "Signed artifact ready" (NOT expired) and downloads 200.
    const dueDetailHtml = renderToStaticMarkup(
      await StatementDetailPage({
        params: Promise.resolve({ period: "2026-08" }),
        searchParams: Promise.resolve({ bank: "acme", locale: "en" }),
      }),
    );
    expect(dueDetailHtml).toContain("Signed artifact ready");
    expect(dueDetailHtml).not.toContain("Artifact expired");

    const invoke = (id: string) =>
      getStatementArtifact(
        new NextRequest(
          `http://localhost:3000/artifacts/statements/${id}?bank=acme&role=bank_finance`,
          { headers: { cookie: `drts_bank_console_session=${financeCookie}` } },
        ),
        { params: Promise.resolve({ id }) },
      );

    // Valid exact artifactId and exact period both return 200 application/pdf.
    expect((await invoke(`${artifactId}.pdf`)).status).toBe(200);
    expect((await invoke("2026-08")).status).toBe(200);

    // 3. Partial / substring IDs MUST return 404 NOT_FOUND (never substring-match 2026-08).
    for (const partialId of [
      "2026-0.pdf",
      "tenant-demo-001.pdf",
      "settlement-statement.pdf",
      ".pdf",
    ]) {
      const partialRes = await invoke(partialId);
      expect(partialRes.status).toBe(404);
      expect(await partialRes.json()).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
    }

    // 4. Clock past expiresAt (+1s) MUST return 410 ARTIFACT_EXPIRED.
    headerSignedAt = new Date(Date.now() - 20 * 60_000).toISOString();
    headerExpiresAt = new Date(Date.now() - 1000).toISOString();
    const expiredHeaderRes = await invoke(`${artifactId}.pdf`);
    expect(expiredHeaderRes.status).toBe(410);
    expect(await expiredHeaderRes.json()).toMatchObject({
      ok: false,
      error: { code: "ARTIFACT_EXPIRED" },
    });

    // 5. Expired statement artifact metadata shows expired in SSR and returns 410 on download.
    metadataExpiresAt = new Date(Date.now() - 1000).toISOString();
    const expiredDetailHtml = renderToStaticMarkup(
      await StatementDetailPage({
        params: Promise.resolve({ period: "2026-08" }),
        searchParams: Promise.resolve({ bank: "acme", locale: "en" }),
      }),
    );
    expect(expiredDetailHtml).toContain("Artifact expired, re-issue required");
    expect(expiredDetailHtml).toContain('data-drt-artifact-state="expired"');
    expect((await invoke(`${artifactId}.pdf`)).status).toBe(410);

    // 6. Unavailable artifact returns 404 ARTIFACT_UNAVAILABLE.
    metadataExpiresAt = undefined;
    artifactAvailable = false;
    const unavailRes = await invoke(`${artifactId}.pdf`);
    expect(unavailRes.status).toBe(404);
    expect(await unavailRes.json()).toMatchObject({
      ok: false,
      error: { code: "ARTIFACT_UNAVAILABLE" },
    });
  });

  it("R2.5: rejects mismatched tenant/period/statementId/status receipts with 502 in BFF POST and rejects incomplete/invalid receipts in StatementDisputeAction UI", async () => {
    const financeCookie = signSessionRole("bank_finance", "acme");
    const validUpstreamReceipt = {
      issue_id: "recon-partner_sponsor_mismatch-r25",
      statement_id: "settlement-statement-tenant-demo-001-2026-08",
      tenant_id: "tenant-demo-001",
      period: "2026-08",
      trip_id: "trip_r25_001",
      issue_type: "partner_sponsor_mismatch",
      channel_key: "partner_airport",
      status: "open",
      summary: "Subsidy discrepancy",
      benefit_reference_masked: "BEN-...01",
      issuer_authorization_ref_masked: "AUTH...01",
      opened_by: "bank-console:tenant-demo-001:bank_finance",
      created_at: "2026-08-11T00:00:00Z",
    };

    const callPost = async (upstreamReceipt: Record<string, unknown>) => {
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
          return jsonEnvelope(upstreamReceipt, 201);
        }),
      );
      return reportStatementDispute(
        new NextRequest(
          "http://localhost:3000/statements/2026-08/disputes?bank=acme&role=bank_finance",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              cookie: `drts_bank_console_session=${financeCookie}`,
            },
            body: JSON.stringify({
              tripId: "trip_r25_001",
              reason: "Subsidy discrepancy",
            }),
          },
        ),
        { params: Promise.resolve({ period: "2026-08" }) },
      );
    };

    // Positive: valid active statuses (open, assigned, reopened) with matching ownership succeed.
    for (const status of ["open", "assigned", "reopened"]) {
      const okRes = await callPost({ ...validUpstreamReceipt, status });
      expect(okRes.status).toBe(201);
      expect(await okRes.json()).toMatchObject({
        ok: true,
        data: {
          issueId: validUpstreamReceipt.issue_id,
          tenantId: "tenant-demo-001",
          period: "2026-08",
          tripId: "trip_r25_001",
          status,
        },
      });
    }

    // Negative: mismatched tenant+statementId, mismatched period+statementId, invalid status, or missing ownership fields -> 502.
    const invalidUpstreamCases: Array<Record<string, unknown>> = [
      {
        ...validUpstreamReceipt,
        tenant_id: "tenant-contoso-001",
        statement_id: "settlement-statement-tenant-contoso-001-2026-08",
      },
      {
        ...validUpstreamReceipt,
        period: "2026-07",
        statement_id: "settlement-statement-tenant-demo-001-2026-07",
      },
      {
        ...validUpstreamReceipt,
        status: "failed",
      },
      {
        ...validUpstreamReceipt,
        status: "resolved",
      },
      {
        ...validUpstreamReceipt,
        tenant_id: undefined,
      },
      {
        ...validUpstreamReceipt,
        period: undefined,
      },
    ];
    for (const badReceipt of invalidUpstreamCases) {
      const badRes = await callPost(badReceipt);
      expect(badRes.status).toBe(502);
      expect(await badRes.json()).toMatchObject({
        ok: false,
        error: { code: "INVALID_UPSTREAM_RESPONSE" },
      });
    }

    // UI negative cases: missing tripId/status/period or invalid status=failed must NOT mark line disputed.
    const load = createBankUiLoader(mockCookieValues);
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

    const invalidUiPayloads: Array<Record<string, unknown>> = [
      { issueId: "recon-missing-fields" },
      {
        issueId: "recon-missing-status",
        period: "2026-08",
        tripId: "trip_ui_r25",
      },
      {
        issueId: "recon-failed-status",
        period: "2026-08",
        tripId: "trip_ui_r25",
        status: "failed",
      },
      {
        issueId: "recon-wrong-period",
        period: "2026-07",
        tripId: "trip_ui_r25",
        status: "open",
      },
    ];
    for (const badData of invalidUiPayloads) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          new Response(JSON.stringify({ ok: true, data: badData }), {
            status: 201,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
      const mounted = await mountInJsdom(
        React.createElement(StatementDisputeAction, {
          period: "2026-08",
          tripId: "trip_ui_r25",
          bankCode: "acme",
          role: "bank_finance",
          locale: "en",
          canReportDispute: true,
          initialDisputed: false,
        }),
      );
      try {
        await mounted.click(
          '[data-drt-operation="bank-statement-report-dispute"]',
        );
        await mounted.setInputValue("reason", "UI receipt validation check");
        await mounted.submitForm();
        expect(
          mounted.container.querySelector('[data-drt-dispute-state="disputed"]'),
        ).toBeNull();
        expect(
          mounted.container.querySelector('[role="alert"]')?.textContent ?? "",
        ).toContain("Dispute submission failed");
      } finally {
        await mounted.unmount();
      }
    }
  });

  it("R3.5: BFF dispute route strictly requires string issueType='partner_sponsor_mismatch' and channelKey='partner_airport' (rejects missing, numeric, or mismatched with 502 while preserving 201)", async () => {
    const financeCookie = signSessionRole("bank_finance", "acme");
    const validUpstreamReceipt: Record<string, unknown> = {
      issue_id: "recon-partner_sponsor_mismatch-r35-ok",
      statement_id: "settlement-statement-tenant-demo-001-2026-08",
      tenant_id: "tenant-demo-001",
      period: "2026-08",
      trip_id: "trip_acme_r35",
      issue_type: "partner_sponsor_mismatch",
      channel_key: "partner_airport",
      status: "open",
      summary: "Expected subsidy TWD 1234.56",
      benefit_reference_masked: "BEN-...01",
      issuer_authorization_ref_masked: "AUTH...01",
      opened_by: "bank-console:acme:bank_finance",
      created_at: "2026-08-12T00:00:00Z",
    };

    const callPost = async (upstreamReceipt: Record<string, unknown>) => {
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
          return jsonEnvelope(upstreamReceipt, 201);
        }),
      );
      return reportStatementDispute(
        new NextRequest(
          "http://localhost:3000/statements/2026-08/disputes?bank=acme",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              cookie: `drts_bank_console_session=${financeCookie}`,
            },
            body: JSON.stringify({
              tripId: "trip_acme_r35",
              reason: "Expected subsidy TWD 1234.56",
            }),
          },
        ),
        { params: Promise.resolve({ period: "2026-08" }) },
      );
    };

    // Valid snake_case receipt -> 201 ok:true
    const okRes = await callPost(validUpstreamReceipt);
    expect(okRes.status).toBe(201);
    expect(await okRes.json()).toMatchObject({
      ok: true,
      data: {
        issueId: "recon-partner_sponsor_mismatch-r35-ok",
        issueType: "partner_sponsor_mismatch",
        channelKey: "partner_airport",
      },
    });

    // Missing issue_type / channel_key, numeric 33 / 22, or wrong values -> 502 INVALID_UPSTREAM_RESPONSE
    const withoutBoth = { ...validUpstreamReceipt };
    delete withoutBoth.issue_type;
    delete withoutBoth.channel_key;

    const withoutIssueType = { ...validUpstreamReceipt };
    delete withoutIssueType.issue_type;

    const withoutChannelKey = { ...validUpstreamReceipt };
    delete withoutChannelKey.channel_key;

    const invalidCases: Array<Record<string, unknown>> = [
      withoutBoth,
      withoutIssueType,
      withoutChannelKey,
      { ...validUpstreamReceipt, issue_type: 33, channel_key: 22 },
      { ...validUpstreamReceipt, issue_type: 33 },
      { ...validUpstreamReceipt, channel_key: 22 },
      { ...validUpstreamReceipt, issue_type: "forwarder_status_mismatch" },
      { ...validUpstreamReceipt, channel_key: "enterprise_dispatch" },
    ];

    for (const badReceipt of invalidCases) {
      const badRes = await callPost(badReceipt);
      expect(badRes.status).toBe(502);
      expect(await badRes.json()).toMatchObject({
        ok: false,
        error: { code: "INVALID_UPSTREAM_RESPONSE" },
      });
    }
  });

  it("R3.4: BFF GET /artifacts/statements/[id] enforces cross-instance manifest parity between statement list and PDF artifact headers, returning 200 on match and 502 ARTIFACT_MANIFEST_MISMATCH on divergence", async () => {
    const financeCookie = signSessionRole("bank_finance", "acme");
    const tenantId = "tenant-demo-001";
    const artifactId = `settlement-statement-${tenantId}-2026-08`;
    const statementManifestHash = "e".repeat(64);
    const sameCompletedAt = "2026-08-10T05:30:00Z";
    const pdfBytes = Buffer.from(
      `%PDF-1.4\n% R3.4 cross-instance deterministic statement ${artifactId}\n%%EOF\n`,
      "utf8",
    );
    const pdfSha256 = createHash("sha256").update(pdfBytes).digest("hex");

    const statementItem = {
      statement_id: artifactId,
      tenant_id: tenantId,
      period: "2026-08",
      status: "published" as const,
      lines: [
        {
          trip_id: "trip-acme-0810",
          completed_at: sameCompletedAt,
          fare: { amount_minor: 145000, currency: "TWD" },
          subsidised_amount: { amount_minor: 120000, currency: "TWD" },
          paid_amount: { amount_minor: 25000, currency: "TWD" },
          benefit_reference: "BEN-ACME-202608-001",
          issuer_authorization_ref: "AUTH-ACME-001",
          cardholder_ref_masked: "CH••••11",
          disputed: false,
          dispute_issue_id: null,
          dispute_status: null,
          dispute_summary: null,
        },
        {
          trip_id: "trip-acme-0811",
          completed_at: sameCompletedAt,
          fare: { amount_minor: 160000, currency: "TWD" },
          subsidised_amount: { amount_minor: 120000, currency: "TWD" },
          paid_amount: { amount_minor: 40000, currency: "TWD" },
          benefit_reference: "BEN-ACME-202608-002",
          issuer_authorization_ref: "AUTH-ACME-002",
          cardholder_ref_masked: "CH••••22",
          disputed: false,
          dispute_issue_id: null,
          dispute_status: null,
          dispute_summary: null,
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
        manifest_hash: statementManifestHash,
        available: true,
        content_type: "application/pdf",
        filename: `${artifactId}.pdf`,
      },
      generated_at: "2026-08-11T00:00:00Z",
    };

    let artifactManifestHash = statementManifestHash;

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
        if (url.pathname === "/api/tenant/settlement-statements") {
          return jsonEnvelope({ items: [statementItem] }, 200);
        }
        if (
          url.pathname === "/api/tenant/settlement-statements/2026-08/artifact"
        ) {
          return new Response(new Uint8Array(pdfBytes), {
            status: 200,
            headers: {
              "content-type": "application/pdf",
              "content-disposition": `attachment; filename="${artifactId}.pdf"`,
              "x-drts-artifact-id": artifactId,
              "x-drts-artifact-sha256": pdfSha256,
              "x-drts-statement-manifest-hash": artifactManifestHash,
              "x-drts-signature": "c".repeat(64),
              "x-drts-signature-key-id": "phase1-controlled-download-key-v1",
              "x-drts-signature-version": "1",
              "x-drts-signed-at": new Date(Date.now() - 60_000).toISOString(),
              "x-drts-expires-at": new Date(
                Date.now() + 15 * 60_000,
              ).toISOString(),
            },
          });
        }
        return jsonEnvelope({ items: [] }, 200);
      }),
    );

    const matchedRes = await getStatementArtifact(
      new NextRequest(
        "http://localhost:3000/artifacts/statements/2026-08.pdf?bank=acme",
        {
          headers: { cookie: `drts_bank_console_session=${financeCookie}` },
        },
      ),
      { params: Promise.resolve({ id: "2026-08.pdf" }) },
    );
    expect(matchedRes.status).toBe(200);
    expect(matchedRes.headers.get("content-type")).toBe("application/pdf");
    expect(matchedRes.headers.get("x-drts-statement-manifest-hash")).toBe(
      statementManifestHash,
    );
    const body = Buffer.from(await matchedRes.arrayBuffer());
    expect(Buffer.compare(body, pdfBytes)).toBe(0);

    // Negative control: if another upstream instance served a divergent line-order manifest hash, fail closed with 502.
    artifactManifestHash = "d".repeat(64);
    const mismatchedRes = await getStatementArtifact(
      new NextRequest(
        "http://localhost:3000/artifacts/statements/2026-08.pdf?bank=acme",
        {
          headers: { cookie: `drts_bank_console_session=${financeCookie}` },
        },
      ),
      { params: Promise.resolve({ id: "2026-08.pdf" }) },
    );
    expect(mismatchedRes.status).toBe(502);
    expect(await mismatchedRes.json()).toMatchObject({
      ok: false,
      error: { code: "ARTIFACT_MANIFEST_MISMATCH" },
    });
  });

  it("R4.3: does not infer PDF artifact availability from lines.length when artifact_ref is omitted, null, legacy-incomplete, or unconfirmed, while preserving confirmed PDF downloads", async () => {
    const artifactId = "settlement-statement-tenant-demo-001-2026-08";
    const validPdf = Buffer.from(
      `%PDF-1.4\n% R4.3 valid signed statement ${artifactId}\n%%EOF\n`,
      "utf8",
    );
    const validSha256 = createHash("sha256").update(validPdf).digest("hex");

    type ArtifactVariant =
      | "omitted"
      | "null"
      | "legacy_no_availability"
      | "available_false"
      | "available_true_non_pdf_type"
      | "available_true_missing_filename"
      | "confirmed_pdf";

    let currentVariant: ArtifactVariant = "omitted";
    let upstreamArtifactFetchCount = 0;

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
          const items = makeStatementsPayload({
            tenantId: "tenant-demo-001",
            available: currentVariant === "confirmed_pdf",
          }) as Array<Record<string, unknown>>;
          const item = items[0]!;
          if (currentVariant === "omitted") {
            delete item.artifact_ref;
          } else if (currentVariant === "null") {
            item.artifact_ref = null;
          } else if (currentVariant === "legacy_no_availability") {
            item.artifact_ref = {
              artifact_id: artifactId,
              kind: "settlement_statement",
              manifest_hash: "f".repeat(64),
            };
          } else if (currentVariant === "available_true_non_pdf_type") {
            item.artifact_ref = {
              artifact_id: artifactId,
              kind: "settlement_statement",
              manifest_hash: "f".repeat(64),
              available: true,
              content_type: "text/plain",
              filename: `${artifactId}.pdf`,
            };
          } else if (currentVariant === "available_true_missing_filename") {
            item.artifact_ref = {
              artifact_id: artifactId,
              kind: "settlement_statement",
              manifest_hash: "f".repeat(64),
              available: true,
              content_type: "application/pdf",
              filename: null,
            };
          }
          return jsonEnvelope({ items });
        }
        if (
          url.pathname === "/api/tenant/settlement-statements/2026-08/artifact"
        ) {
          upstreamArtifactFetchCount += 1;
          if (currentVariant !== "confirmed_pdf") {
            return jsonEnvelope(
              {
                error: {
                  code: "SETTLEMENT_STATEMENT_ARTIFACT_NOT_FOUND",
                  message:
                    "No signed settlement statement PDF artifact is available for this period.",
                },
              },
              404,
            );
          }
          return new Response(validPdf, {
            status: 200,
            headers: {
              "content-type": "application/pdf",
              "content-disposition": `attachment; filename="${artifactId}.pdf"`,
              "x-drts-artifact-id": artifactId,
              "x-drts-artifact-sha256": validSha256,
              "x-drts-statement-manifest-hash": "f".repeat(64),
              "x-drts-signature-key-id": "phase1-controlled-download-key-v1",
              "x-drts-signature-version": "1",
              "x-drts-signature": "c".repeat(64),
              "x-drts-signed-at": new Date(Date.now() - 60_000).toISOString(),
              "x-drts-expires-at": new Date(
                Date.now() + 15 * 60_000,
              ).toISOString(),
            },
          });
        }
        throw new Error(`Unexpected URL in R4.3 test: ${url.pathname}`);
      }),
    );

    const financeCookie = signSessionRole("bank_finance", "acme");
    mockCookieValues.set("drts_bank_console_session", financeCookie);
    const load = createBankUiLoader(mockCookieValues);
    const StatementsPage = load<{
      default: (props: {
        searchParams?: Promise<Record<string, string | string[] | undefined>>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/statements/page")).default;
    const StatementDetailPage = load<{
      default: (props: {
        params: Promise<{ period: string }>;
        searchParams?: Promise<Record<string, string | string[] | undefined>>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/statements/[period]/page")).default;

    const negativeCases: Array<{
      variant: Exclude<ArtifactVariant, "confirmed_pdf">;
      rawRef: Record<string, unknown> | null | undefined;
    }> = [
      { variant: "omitted", rawRef: undefined },
      { variant: "null", rawRef: null },
      {
        variant: "legacy_no_availability",
        rawRef: {
          artifact_id: artifactId,
          kind: "settlement_statement",
          manifest_hash: "f".repeat(64),
        },
      },
      {
        variant: "available_false",
        rawRef: {
          artifact_id: artifactId,
          kind: "settlement_statement",
          manifest_hash: "f".repeat(64),
          available: false,
          content_type: null,
          filename: null,
        },
      },
      {
        variant: "available_true_non_pdf_type",
        rawRef: {
          artifact_id: artifactId,
          kind: "settlement_statement",
          manifest_hash: "f".repeat(64),
          available: true,
          content_type: "text/plain",
          filename: `${artifactId}.pdf`,
        },
      },
      {
        variant: "available_true_missing_filename",
        rawRef: {
          artifact_id: artifactId,
          kind: "settlement_statement",
          manifest_hash: "f".repeat(64),
          available: true,
          content_type: "application/pdf",
          filename: null,
        },
      },
    ];

    for (const testCase of negativeCases) {
      currentVariant = testCase.variant;
      upstreamArtifactFetchCount = 0;

      const mapped = mapStatementsFromApi(
        [
          {
            statement_id: artifactId,
            period: "2026-08",
            status: "published",
            lines: [{ trip_id: "trip_r43_001" }],
            ...(testCase.rawRef !== undefined
              ? { artifact_ref: testCase.rawRef as never }
              : {}),
          },
        ],
        "Test Program",
      );
      expect(mapped[0]!.artifactAvailable).toBe(false);
      expect(mapped[0]!.artifactContentType).toBeNull();
      expect(mapped[0]!.artifactFilename).toBeNull();

      const listHtml = renderToStaticMarkup(
        await StatementsPage({
          searchParams: Promise.resolve({ bank: "acme", locale: "en" }),
        }),
      );
      expect(listHtml).toContain('data-drt-artifact-state="unavailable"');
      expect(listHtml).toContain("Signed artifact unavailable");
      expect(listHtml).not.toContain('data-drt-operation="bank-statement-download"');
      expect(listHtml).not.toContain(`/artifacts/statements/${artifactId}.pdf`);

      const detailHtml = renderToStaticMarkup(
        await StatementDetailPage({
          params: Promise.resolve({ period: "2026-08" }),
          searchParams: Promise.resolve({ bank: "acme", locale: "en" }),
        }),
      );
      expect(detailHtml).toContain('data-drt-artifact-state="unavailable"');
      expect(detailHtml).toContain("Signed artifact unavailable");
      expect(detailHtml).not.toContain("Signed artifact ready");
      expect(detailHtml).not.toContain(`/artifacts/statements/${artifactId}.pdf`);

      const downloadRes = await getStatementArtifact(
        new NextRequest(
          `http://localhost:3000/artifacts/statements/2026-08.pdf?bank=acme&role=bank_finance`,
          { headers: { cookie: `drts_bank_console_session=${financeCookie}` } },
        ),
        { params: Promise.resolve({ id: "2026-08.pdf" }) },
      );
      expect(downloadRes.status).toBe(404);
      expect(await downloadRes.json()).toMatchObject({
        ok: false,
        error: { code: "ARTIFACT_UNAVAILABLE" },
      });
      expect(upstreamArtifactFetchCount).toBe(0);
    }

    // Positive control: API-confirmed PDF artifact renders download link and streams 200 application/pdf.
    currentVariant = "confirmed_pdf";
    upstreamArtifactFetchCount = 0;

    const confirmedListHtml = renderToStaticMarkup(
      await StatementsPage({
        searchParams: Promise.resolve({ bank: "acme", locale: "en" }),
      }),
    );
    expect(confirmedListHtml).toContain('data-drt-operation="bank-statement-download"');
    expect(confirmedListHtml).toContain(`/artifacts/statements/${artifactId}.pdf`);

    const confirmedDetailHtml = renderToStaticMarkup(
      await StatementDetailPage({
        params: Promise.resolve({ period: "2026-08" }),
        searchParams: Promise.resolve({ bank: "acme", locale: "en" }),
      }),
    );
    expect(confirmedDetailHtml).toContain("Signed artifact ready");
    expect(confirmedDetailHtml).toContain(`/artifacts/statements/${artifactId}.pdf`);

    const confirmedRes = await getStatementArtifact(
      new NextRequest(
        `http://localhost:3000/artifacts/statements/2026-08.pdf?bank=acme&role=bank_finance`,
        { headers: { cookie: `drts_bank_console_session=${financeCookie}` } },
      ),
      { params: Promise.resolve({ id: "2026-08.pdf" }) },
    );
    expect(confirmedRes.status).toBe(200);
    expect(confirmedRes.headers.get("content-type")).toBe("application/pdf");
    expect(confirmedRes.headers.get("content-disposition")).toBe(
      `attachment; filename="${artifactId}.pdf"`,
    );
    const confirmedBytes = Buffer.from(await confirmedRes.arrayBuffer());
    expect(confirmedBytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(Buffer.compare(confirmedBytes, validPdf)).toBe(0);
    expect(upstreamArtifactFetchCount).toBe(1);
  });
});
