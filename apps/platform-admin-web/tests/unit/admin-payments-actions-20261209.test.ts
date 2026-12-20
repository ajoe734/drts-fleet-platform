// @vitest-environment jsdom
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { resolve } from "node:path";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DriverStatementRecord,
  PlatformAdminTenantRecord,
  ReconciliationIssueRecord,
} from "@drts/contracts";
import * as canvas from "@drts/ui-web";
import { ApiClient } from "@drts/api-client";
import { t as translate, type Locale } from "../../lib/translations";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";

const appRoot = resolve(__dirname, "../..");

let activeClient: ApiClient;
const locale: Locale = "en";

const tt = (key: string, params?: Record<string, string | number>) =>
  translate(key, locale, params);

function loadPaymentsPage() {
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/ui-web": canvas,
    "next/navigation": {
      useRouter: () => ({ push: vi.fn() }),
    },
    "@/components/assistant/route-context": {
      usePlatformAdminAssistantPage: () => {},
    },
    "@/lib/admin-client": {
      usePlatformAdminClient: () => activeClient,
      formatDateTime: (value?: string | null) => value ?? "—",
    },
    "@/lib/i18n": {
      useTranslation: () => ({ locale, t: tt }),
    },
  });

  return load<{ default: React.ComponentType }>(
    resolve(appRoot, "app/payments/page.tsx"),
  ).default;
}

const SAMPLE_TENANTS: PlatformAdminTenantRecord[] = [
  {
    id: "tenant-alpha",
    code: "ALPHA",
    name: "Alpha Logistics",
    status: "active",
    enabledModules: [],
    quotas: {} as PlatformAdminTenantRecord["quotas"],
    bootstrapDefaults: {} as PlatformAdminTenantRecord["bootstrapDefaults"],
    integrationPackage:
      {} as PlatformAdminTenantRecord["integrationPackage"],
    rollout: {} as PlatformAdminTenantRecord["rollout"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

function sampleIssues(): ReconciliationIssueRecord[] {
  return [
    {
      issueId: "issue-open-001",
      issueType: "partner_sponsor_mismatch",
      source: "finance_manual",
      status: "open",
      channelKey: "partner_airport",
      summary: "Sponsor mismatch on partner trip",
      ownerId: null,
      openedBy: "finance.console",
      orderId: null,
      tenantId: null,
      partnerId: null,
      partnerProgramId: null,
      sponsorReference: null,
      mirrorOrderId: null,
      externalOrderId: "ext-001",
      linkedReconciliationJobId: null,
      linkedInvoiceId: null,
      linkedReimbursementBatchId: null,
      forwardedFinanceContext: null,
      resolutionCode: null,
      resolutionSummary: null,
      resolvedAt: null,
      reopenCount: 0,
      evidenceArtifactIds: [],
      comments: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];
}

function createPaymentsHarness() {
  const issues = sampleIssues();
  const statements: DriverStatementRecord[] = [];
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let nextCommentError:
    | { status: number; code: string; message: string }
    | null = null;

  const fetchImpl = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(rawUrl, "http://localhost");
    const path = url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      init?.body && typeof init.body === "string"
        ? JSON.parse(init.body)
        : undefined;

    requests.push({ method, path, body });

    if (method === "GET" && path === "/api/settlement/invoices") {
      return Response.json(
        { data: { items: [] }, meta: { requestId: "req-invoices" } },
        { status: 200 },
      );
    }
    if (method === "GET" && path === "/api/driver-statements") {
      return Response.json(
        {
          data: { items: statements.map((s) => ({ ...s })) },
          meta: { requestId: "req-statements" },
        },
        { status: 200 },
      );
    }
    if (method === "GET" && path === "/api/reimbursements") {
      return Response.json(
        { data: { items: [] }, meta: { requestId: "req-reimbursements" } },
        { status: 200 },
      );
    }
    if (method === "GET" && path === "/api/settlement/reconciliation-issues") {
      return Response.json(
        {
          data: { items: issues.map((issue) => ({ ...issue })) },
          meta: { requestId: "req-issues" },
        },
        { status: 200 },
      );
    }
    if (method === "GET" && path === "/api/settlement/matrix") {
      return Response.json(
        { data: { items: [] }, meta: { requestId: "req-matrix" } },
        { status: 200 },
      );
    }
    if (method === "GET" && path === "/api/platform-admin/tenants") {
      return Response.json(
        {
          data: { items: SAMPLE_TENANTS },
          meta: { requestId: "req-tenants" },
        },
        { status: 200 },
      );
    }
    if (method === "POST" && path === "/api/driver-statements/generate") {
      const command = body as { periodMonth: string; driverId?: string };
      const generated: DriverStatementRecord = {
        statementId: "statement-001",
        driverId: command.driverId ?? "all-drivers",
        periodMonth: command.periodMonth,
        receiptNo: "RCPT-001",
        payoutStatus: "pending",
        grossEarning: { amountMinor: 100000, currency: "TWD" },
        serviceFee: { amountMinor: 15000, currency: "TWD" },
        subsidy: { amountMinor: 0, currency: "TWD" },
        netAmount: { amountMinor: 85000, currency: "TWD" },
        feePlanVersion: "df_v01",
        lines: [],
        createdAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:00.000Z",
      };
      statements.push(generated);
      return Response.json(
        { data: generated, meta: { requestId: "req-generate-statement" } },
        { status: 200 },
      );
    }
    if (
      method === "POST" &&
      path === "/api/settlement/reconciliation-issues/issue-open-001/comment"
    ) {
      if (nextCommentError) {
        const failure = nextCommentError;
        nextCommentError = null;
        return Response.json(
          { error: { code: failure.code, message: failure.message } },
          { status: failure.status },
        );
      }
      const command = body as { actorId: string; message: string };
      const issue = issues.find((item) => item.issueId === "issue-open-001")!;
      issue.comments.push({
        commentId: `comment-${issue.comments.length + 1}`,
        actorId: command.actorId,
        message: command.message,
        artifactIds: [],
        createdAt: "2026-12-11T01:00:00.000Z",
      });
      issue.updatedAt = "2026-12-11T01:00:00.000Z";
      return Response.json(
        { data: { ...issue }, meta: { requestId: "req-add-comment" } },
        { status: 200 },
      );
    }

    return Response.json(
      {
        error: {
          code: "UNEXPECTED_ROUTE",
          message: `Unexpected route ${method} ${path}`,
        },
      },
      { status: 404 },
    );
  };

  return {
    issues,
    statements,
    requests,
    fetchImpl,
    failNextComment(error: { status: number; code: string; message: string }) {
      nextCommentError = error;
    },
  };
}

async function waitForFinanceLoaded() {
  await waitFor(() => {
    expect(screen.queryByText(tt("payments.loading"))).toBeNull();
  });
}

describe("ADMIN-PAYMENTS-INVOICE-STATEMENT-ACTIONS-20261209: payments page actions", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("drops the hardcoded tenant-demo-001 default and offers real platform tenants for a new reconciliation issue", async () => {
    const harness = createPaymentsHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PaymentsPage = loadPaymentsPage();
    render(React.createElement(PaymentsPage));
    await waitForFinanceLoaded();

    fireEvent.click(
      screen.getByRole("button", { name: tt("payments.reconciliation.open") }),
    );

    const tenantSelect = screen.getByLabelText(
      tt("payments.col.tenant"),
    ) as HTMLSelectElement;

    expect(tenantSelect.value).toBe("");
    expect(within(tenantSelect).queryByText(/tenant-demo-001/)).toBeNull();
    expect(
      within(tenantSelect).getByText("Alpha Logistics (ALPHA)"),
    ).toBeTruthy();
  });

  it("generates driver statements through POST /api/driver-statements/generate and refreshes the statements tab", async () => {
    const harness = createPaymentsHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PaymentsPage = loadPaymentsPage();
    render(React.createElement(PaymentsPage));
    await waitForFinanceLoaded();

    fireEvent.click(
      screen.getByRole("tab", { name: tt("payments.statementsTitle") }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: tt("payments.generateStatements") }),
    );

    const periodInput = screen.getByLabelText(
      tt("payments.form.periodMonth"),
    ) as HTMLInputElement;
    const form = periodInput.closest("form") as HTMLFormElement;

    fireEvent.change(periodInput, { target: { value: "2026-12" } });
    fireEvent.change(within(form).getByLabelText(tt("payments.col.driver")), {
      target: { value: "  drv-77  " },
    });

    fireEvent.click(
      within(form).getByRole("button", {
        name: tt("payments.generateStatements"),
      }),
    );

    await waitFor(() => {
      expect(screen.getByText("RCPT-001")).toBeTruthy();
    });

    const generateRequests = harness.requests.filter(
      (req) =>
        req.method === "POST" &&
        req.path === "/api/driver-statements/generate",
    );
    expect(generateRequests).toHaveLength(1);
    expect(generateRequests[0]!.body).toEqual({
      periodMonth: "2026-12",
      driverId: "drv-77",
    });
  });

  it("requires a period month before calling the generate-statements endpoint", async () => {
    const harness = createPaymentsHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PaymentsPage = loadPaymentsPage();
    render(React.createElement(PaymentsPage));
    await waitForFinanceLoaded();

    fireEvent.click(
      screen.getByRole("tab", { name: tt("payments.statementsTitle") }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: tt("payments.generateStatements") }),
    );

    const periodInput = screen.getByLabelText(tt("payments.form.periodMonth"));
    const form = periodInput.closest("form") as HTMLFormElement;

    fireEvent.click(
      within(form).getByRole("button", {
        name: tt("payments.generateStatements"),
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          new RegExp(tt("payments.page.periodMonthRequired")),
        ),
      ).toBeTruthy();
    });
    expect(
      harness.requests.filter(
        (req) =>
          req.method === "POST" &&
          req.path === "/api/driver-statements/generate",
      ),
    ).toHaveLength(0);
  });

  it("adds a reconciliation issue comment through POST .../comment and renders it in the comment history", async () => {
    const harness = createPaymentsHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PaymentsPage = loadPaymentsPage();
    render(React.createElement(PaymentsPage));
    await waitForFinanceLoaded();

    const issueRow = screen.getByText("issue-open-001").closest("tr")!;
    fireEvent.click(
      within(issueRow).getByRole("button", {
        name: tt("payments.reconciliation.addComment"),
      }),
    );

    const commentField = screen.getByLabelText(
      tt("payments.reconciliation.comment"),
    );
    const form = commentField.closest("form") as HTMLFormElement;

    fireEvent.change(commentField, {
      target: { value: "Confirmed with partner finance team." },
    });
    fireEvent.click(
      within(form).getByRole("button", {
        name: tt("payments.reconciliation.addComment"),
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByText("Confirmed with partner finance team."),
      ).toBeTruthy();
    });

    const commentRequests = harness.requests.filter(
      (req) =>
        req.method === "POST" &&
        req.path ===
          "/api/settlement/reconciliation-issues/issue-open-001/comment",
    );
    expect(commentRequests).toHaveLength(1);
    expect(commentRequests[0]!.body).toMatchObject({
      message: "Confirmed with partner finance team.",
    });
  });

  it("surfaces an add-comment API error honestly instead of fabricating a saved comment", async () => {
    const harness = createPaymentsHarness();
    harness.failNextComment({
      status: 403,
      code: "ISSUE_COMMENT_FORBIDDEN",
      message: "Actor is not permitted to comment on this issue.",
    });
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PaymentsPage = loadPaymentsPage();
    render(React.createElement(PaymentsPage));
    await waitForFinanceLoaded();

    const issueRow = screen.getByText("issue-open-001").closest("tr")!;
    fireEvent.click(
      within(issueRow).getByRole("button", {
        name: tt("payments.reconciliation.addComment"),
      }),
    );

    const commentField = screen.getByLabelText(
      tt("payments.reconciliation.comment"),
    );
    const form = commentField.closest("form") as HTMLFormElement;

    fireEvent.change(commentField, { target: { value: "This will fail." } });
    fireEvent.click(
      within(form).getByRole("button", {
        name: tt("payments.reconciliation.addComment"),
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Actor is not permitted to comment on this issue\./),
      ).toBeTruthy();
    });
    expect(harness.issues[0]!.comments).toHaveLength(0);
  });

  it("exports the active reconciliation tab to a client-side CSV download without calling an export API", async () => {
    const harness = createPaymentsHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PaymentsPage = loadPaymentsPage();
    render(React.createElement(PaymentsPage));
    await waitForFinanceLoaded();

    const requestCountBeforeExport = harness.requests.length;

    const createdUrls: string[] = [];
    const clickSpy = vi.fn();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => {
        createdUrls.push("blob:mock-url");
        return "blob:mock-url";
      }),
      revokeObjectURL: vi.fn(),
    });
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tagName) => {
      const element = originalCreateElement(tagName);
      if (tagName === "a") {
        element.click = clickSpy as unknown as () => void;
      }
      return element;
    });

    fireEvent.click(
      screen.getByRole("button", { name: tt("payments.page.export") }),
    );

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(createdUrls).toHaveLength(1);
    expect(harness.requests).toHaveLength(requestCountBeforeExport);
  });
});
