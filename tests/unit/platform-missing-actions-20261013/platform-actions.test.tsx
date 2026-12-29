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
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as apiClient from "../../../packages/api-client/src/index";
import * as contracts from "@drts/contracts";
import * as canvas from "../../../packages/ui-web/src/index";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

const auditRows = [
  {
    auditId: "audit-visible",
    moduleName: "billing",
    actionName: 'issue,"invoice"\r\n再開立',
    resourceType: "tenant_invoice",
    resourceId: "invoice-1",
    actorId: null,
    actorType: "platform_admin",
    requestId: "request-visible",
    createdAt: "2026-10-13T08:00:00Z",
  },
  {
    auditId: "audit-other-module",
    moduleName: "callcenter",
    actionName: "linked.call",
    resourceType: "tenant_invoice",
    resourceId: "invoice-1",
    actorId: "agent-1",
    actorType: "ops_user",
    requestId: "request-other-module",
    createdAt: "2026-10-13T08:00:00Z",
  },
  {
    auditId: "audit-other-invoice",
    moduleName: "billing",
    actionName: "issue.invoice",
    resourceType: "tenant_invoice",
    resourceId: "invoice-2",
    actorId: "agent-2",
    actorType: "platform_admin",
    requestId: "request-other-invoice",
    createdAt: "2026-10-13T08:00:00Z",
  },
];
const supplyRows = [
  {
    submissionId: "submission-vehicle",
    submissionType: "vehicle_onboarding",
    status: "submitted",
    fleetPartnerName: "Test Fleet",
    fleetPartnerId: "fleet-1",
    subject: "Vehicle application",
    revisionNo: 1,
    submittedAt: "2026-10-13T08:00:00Z",
    businessArea: "taipei",
    supportedServiceProductCodes: ["airport"],
    missingItemsCount: 0,
  },
  {
    submissionId: "submission-driver",
    submissionType: "driver_onboarding",
    status: "submitted",
    fleetPartnerName: "Test Fleet",
    fleetPartnerId: "fleet-1",
    subject: "Driver application",
    revisionNo: 1,
    submittedAt: "2026-10-13T08:00:00Z",
    businessArea: "taipei",
    supportedServiceProductCodes: ["airport"],
    missingItemsCount: 0,
  },
];

const TEST_TENANT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_TENANT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const HEX_COMPLAINT_AUDIT_ID = "b3a6b8d2-5298-40de-aad7-d03690709a3f";

const complaintExportRow = {
  auditId: HEX_COMPLAINT_AUDIT_ID,
  moduleName: "complaints",
  actionName: "export_complaint_case_view",
  resourceType: "complaint_case",
  resourceId: "CASE-TEST",
  tenantId: TEST_TENANT_ID,
  actorId: "admin-1",
  actorType: "platform_admin",
  requestId: "req-complaint-export-001",
  createdAt: "2026-12-29T04:00:00Z",
};

const activeHoldRecord = {
  holdId: "hold-001",
  family: "audit_log" as contracts.EvidenceRetentionFamily,
  subjectId: complaintExportRow.auditId,
  caseNumber: "CASE-2026-100",
  reasonCode: "regulatory_inquiry",
  reasonNote: "Hold for regulator",
  tenantId: TEST_TENANT_ID,
  manifestHash: null,
  status: "active",
  placedByActorId: "admin-1",
  placedByActorType: "platform_admin",
  placedAt: "2026-12-29T03:00:00Z",
  releasedByActorId: null,
  releasedByActorType: null,
  releasedAt: null,
  releaseReason: null,
};

const activeExceptionRecord = {
  exceptionId: "delex-001",
  family: "audit_log" as contracts.EvidenceRetentionFamily,
  subjectId: complaintExportRow.auditId,
  sourceResourceType: "regulatory_request",
  sourceResourceId: "REQ-1",
  reviewerActorId: "admin-1",
  reviewerActorType: "platform_admin",
  expiresAt: "2099-01-01T00:00:00Z",
  reasonCode: "regulatory_request",
  reasonNote: "Exception pending audit",
  tenantId: TEST_TENANT_ID,
  manifestHash: null,
  status: "active",
  requestedByActorId: "admin-1",
  requestedByActorType: "platform_admin",
  requestedAt: "2026-12-29T03:10:00Z",
  resolvedByActorId: null,
  resolvedByActorType: null,
  resolvedAt: null,
  resolutionNote: null,
};

const samplePolicyRecord = {
  family: "audit_log" as contracts.EvidenceRetentionFamily,
  description: "Audit log retention policy",
  authorityModule: "audit-notification",
  hotRetentionDays: 180,
  archiveRetentionDays: 550,
  downloadControl: { mode: "none", ttlMinutes: null },
  legalHold: {
    supported: true,
    placementActors: ["platform_admin", "ops_user"],
    releaseActors: ["platform_admin"],
  },
};

function createDeferredResponse() {
  let resolve!: (value: Response) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(
  options: {
    query?: string;
    empty?: boolean;
    fail?: boolean;
    locale?: "en" | "zh";
    failPolicies?: boolean;
    failLegalHolds?: boolean;
    failDeletionExceptions?: boolean;
    rows?: Record<string, unknown>[];
    policies?: (typeof samplePolicyRecord)[];
    holds?: Record<string, unknown>[];
    exceptions?: Record<string, unknown>[];
    onFetch?: (
      path: string,
      url: URL,
    ) => Response | Promise<Response> | undefined;
  } = {},
) {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const custom = options.onFetch?.(path, url);
    if (custom) return custom;
    let data: unknown;
    if (path === "/api/audit") {
      if (options.fail)
        return new Response("temporarily unavailable", { status: 503 });
      data = { items: options.empty ? [] : (options.rows ?? auditRows) };
    } else if (path === "/api/audit/evidence-policies") {
      if (options.failPolicies)
        return new Response(
          JSON.stringify({
            error: {
              code: "POLICIES_UNAVAILABLE",
              message: "Policies service unavailable",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      data = { policies: options.policies ?? [] };
    } else if (path === "/api/audit/legal-holds") {
      if (options.failLegalHolds)
        return new Response(
          JSON.stringify({
            error: {
              code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
              message:
                "The authoritative evidence governance trail is unavailable.",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      data = { items: options.holds ?? [] };
    } else if (path === "/api/audit/deletion-exceptions") {
      if (options.failDeletionExceptions)
        return new Response(
          JSON.stringify({
            error: {
              code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
              message:
                "The authoritative evidence governance trail is unavailable.",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      data = { items: options.exceptions ?? [] };
    } else if (path === "/api/admin/supply-review/submissions")
      data = { items: supplyRows };
    else throw new Error(`Unexpected request: ${path}`);
    return new Response(JSON.stringify({ data }), {
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const searchParams = new URLSearchParams(options.query);
  const appRoot = resolve("apps/platform-admin-web");
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/contracts": contracts,
    "@drts/ui-web": canvas,
    "@drts/api-client": apiClient,
    "./runtime-config": {
      getRuntimeApiBaseUrl: () => "http://platform-api.unit.test",
    },
    "next/navigation": {
      useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
      useSearchParams: () => searchParams,
    },
    "next/link": ({
      children,
      ...props
    }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
      <a {...props}>{children}</a>
    ),
  });
  const { LanguageProvider } = load<{
    LanguageProvider: React.ComponentType<{
      defaultLocale: "en" | "zh";
      children: React.ReactNode;
    }>;
  }>(resolve(appRoot, "lib/i18n.tsx"));
  const Audit = load<{ default: React.ComponentType }>(
    resolve(appRoot, "app/audit/page.tsx"),
  ).default;
  const Supply = load<{ default: React.ComponentType }>(
    resolve(appRoot, "app/supply-review/page.tsx"),
  ).default;
  const show = (Page: React.ComponentType) =>
    render(
      <LanguageProvider defaultLocale={options.locale ?? "en"}>
        <Page />
      </LanguageProvider>,
    );
  return { Audit, Supply, show, fetchMock };
}

function browserDownloads() {
  const blobs: Blob[] = [];
  const createObjectURL = vi.fn((blob: Blob) => {
    blobs.push(blob);
    return "blob:unit-audit-download";
  });
  const revokeObjectURL = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    },
  );
  const downloads: Array<{ href: string; name: string }> = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    function () {
      downloads.push({ href: this.href, name: this.download });
    },
  );
  return { blobs, downloads, createObjectURL, revokeObjectURL };
}

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolveText, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolveText(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("platform missing actions", () => {
  it("downloads the currently visible resource and module selection with CSV quoting and clears the browser handle", async () => {
    const browser = browserDownloads();
    const { Audit, show, fetchMock } = harness({
      query: "resourceType=tenant_invoice&resourceId=invoice-1",
    });
    show(Audit);
    const exportButton = screen.getByRole("button", {
      name: "Export CSV",
    }) as HTMLButtonElement;
    const billingFilter = await screen.findByRole("button", {
      name: /Billing.*1/i,
    });
    fireEvent.click(billingFilter);
    fireEvent.click(exportButton);
    expect(browser.downloads).toEqual([
      {
        href: "blob:unit-audit-download",
        name: expect.stringMatching(/^audit-\d{4}-\d{2}-\d{2}\.csv$/),
      },
    ]);
    expect(browser.blobs[0].type).toBe("text/csv;charset=utf-8");
    const csv = await readBlob(browser.blobs[0]);
    expect(csv).toContain('"audit-visible"');
    expect(csv).toContain('"issue,""invoice""\r\n再開立"');
    expect(csv).toContain('"platform_admin","","billing"');
    expect(csv).not.toContain("audit-other-module");
    expect(csv).not.toContain("audit-other-invoice");
    expect(screen.getByRole("status").textContent).toContain("1 record");
    await waitFor(() =>
      expect(browser.revokeObjectURL).toHaveBeenCalledWith(
        "blob:unit-audit-download",
      ),
    );
    expect(document.querySelector("a[download]")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    fireEvent.click(screen.getByRole("button", { name: "Retention policies" }));
    expect(exportButton.disabled).toBe(true);
  });

  it.each([
    { empty: true },
    { query: "resourceType=tenant_invoice" },
    { fail: true },
  ])(
    "does not download unavailable or non-visible data: %j",
    async (options) => {
      const browser = browserDownloads();
      const { Audit, show } = harness(options);
      show(Audit);
      await waitFor(() =>
        expect(screen.queryByText("Loading audit log…")).toBeNull(),
      );
      const button = screen.getByRole("button", {
        name: "Export CSV",
      }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
      expect(browser.downloads).toEqual([]);
    },
  );

  it("shows a download failure and lets the same loaded records be retried", async () => {
    const browser = browserDownloads();
    browser.createObjectURL.mockImplementationOnce(() => {
      throw new Error("download unavailable");
    });
    const { Audit, show } = harness({ locale: "zh" });
    show(Audit);
    const button = screen.getByRole("button", {
      name: "匯出 CSV",
    }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    expect(screen.getByRole("alert").textContent).toContain("CSV 下載失敗");
    fireEvent.click(button);
    expect(browser.downloads).toHaveLength(1);
    expect(screen.getByRole("status").textContent).toContain("3");
    await waitFor(() =>
      expect(browser.revokeObjectURL).toHaveBeenCalledTimes(1),
    );
  });

  it("collapses and restores all seven filters without clearing their values or filtered rows", async () => {
    const { Supply, show, fetchMock } = harness();
    show(Supply);
    await screen.findByText("Vehicle application");
    expect(screen.getByText("Driver application")).toBeTruthy();
    expect(screen.getAllByRole("combobox")).toHaveLength(7);
    const type = screen
      .getByRole("option", { name: "Vehicle" })
      .closest("select")!;
    fireEvent.change(type, { target: { value: "vehicle" } });
    expect(screen.queryByText("Driver application")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: /Hide Filters|More Filters/ }),
    );
    expect(screen.queryAllByRole("combobox")).toHaveLength(0);
    expect(screen.getByText("Vehicle application")).toBeTruthy();
    expect(screen.queryByText("Driver application")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More Filters" }));
    expect(screen.getAllByRole("combobox")).toHaveLength(7);
    expect(
      (screen.getByRole("combobox", { name: "Type: All" }) as HTMLSelectElement)
        .value,
    ).toBe("vehicle");
    fireEvent.change(type, { target: { value: "all" } });
    expect(screen.getByText("Driver application")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows auditId query results and flags unavailable governance instead of zero when legal-holds and deletion-exceptions return 503", async () => {
    const browser = browserDownloads();
    const { Audit, show } = harness({
      query: `auditId=${complaintExportRow.auditId}`,
      rows: [complaintExportRow],
      policies: [samplePolicyRecord],
      failLegalHolds: true,
      failDeletionExceptions: true,
    });
    show(Audit);

    await screen.findByText("export_complaint_case_view");
    const alerts = screen.getAllByRole("alert");
    expect(
      alerts.some((el) =>
        /evidence governance|unavailable/i.test(el.textContent ?? ""),
      ),
    ).toBe(true);

    // Must never represent unavailable governance as 0 or empty.
    expect(screen.queryByText(/Active legal holds · 0/)).toBeNull();
    expect(screen.queryByText(/Deletion exceptions · 0/)).toBeNull();
    expect(screen.queryByText("No active legal holds.")).toBeNull();
    expect(screen.queryByText("No active deletion exceptions.")).toBeNull();

    // CSV export must still work for the successfully loaded audit record.
    const exportButton = screen.getByRole("button", {
      name: "Export CSV",
    }) as HTMLButtonElement;
    expect(exportButton.disabled).toBe(false);
    fireEvent.click(exportButton);
    expect(browser.downloads).toHaveLength(1);
    const csv = await readBlob(browser.blobs[0]);
    expect(csv).toContain(complaintExportRow.auditId);
    expect(csv).toContain("export_complaint_case_view");

    // Switching to hold / except tabs must also show unavailable, never empty.
    fireEvent.click(
      screen.getByRole("button", { name: /Active legal holds/i }),
    );
    expect(screen.queryByText("No active legal holds.")).toBeNull();
    expect(
      screen.getAllByText(/not be treated as no active legal holds|unavailable/i)
        .length,
    ).toBeGreaterThan(0);

    fireEvent.click(
      screen.getByRole("button", { name: /Deletion exceptions/i }),
    );
    expect(screen.queryByText("No active deletion exceptions.")).toBeNull();
    expect(
      screen.getAllByText(
        /not be treated as no active deletion exceptions|unavailable/i,
      ).length,
    ).toBeGreaterThan(0);
  });

  it("handles single-endpoint failures independently without hiding healthy data", async () => {
    const cases = [
      {
        label: "only legal-holds fails",
        options: {
          rows: [complaintExportRow],
          policies: [samplePolicyRecord],
          exceptions: [activeExceptionRecord],
          failLegalHolds: true,
        },
        expectAuditVisible: true,
        expectExportEnabled: true,
        expectHoldUnavailable: true,
        expectExceptUnavailable: false,
        expectPolicyUnavailable: false,
      },
      {
        label: "only deletion-exceptions fails",
        options: {
          rows: [complaintExportRow],
          policies: [samplePolicyRecord],
          holds: [activeHoldRecord],
          failDeletionExceptions: true,
        },
        expectAuditVisible: true,
        expectExportEnabled: true,
        expectHoldUnavailable: false,
        expectExceptUnavailable: true,
        expectPolicyUnavailable: false,
      },
      {
        label: "only evidence-policies fails",
        options: {
          rows: [complaintExportRow],
          holds: [activeHoldRecord],
          exceptions: [activeExceptionRecord],
          failPolicies: true,
        },
        expectAuditVisible: true,
        expectExportEnabled: true,
        expectHoldUnavailable: false,
        expectExceptUnavailable: false,
        expectPolicyUnavailable: true,
      },
      {
        label: "only /api/audit fails",
        options: {
          fail: true,
          policies: [samplePolicyRecord],
          holds: [activeHoldRecord],
          exceptions: [activeExceptionRecord],
        },
        expectAuditVisible: false,
        expectExportEnabled: false,
        expectHoldUnavailable: false,
        expectExceptUnavailable: false,
        expectPolicyUnavailable: false,
      },
    ];

    for (const c of cases) {
      cleanup();
      const { Audit, show } = harness(c.options);
      show(Audit);

      await waitFor(() =>
        expect(screen.queryByText("Loading audit log…")).toBeNull(),
      );

      if (c.expectAuditVisible) {
        expect(screen.getByText("export_complaint_case_view")).toBeTruthy();
      } else {
        expect(screen.queryByText("export_complaint_case_view")).toBeNull();
        expect(screen.getAllByText(/Audit log temporarily unavailable/i).length).toBeGreaterThan(0);
        expect(screen.queryByText(/All 0/)).toBeNull();
        expect(screen.queryByText("No audit records match the current filter.")).toBeNull();
      }

      const exportButton = screen.getByRole("button", {
        name: "Export CSV",
      }) as HTMLButtonElement;
      expect(exportButton.disabled).toBe(!c.expectExportEnabled);

      if (c.expectHoldUnavailable) {
        expect(screen.getByText(/Active legal holds · Unavailable/)).toBeTruthy();
        expect(screen.queryByText(/Active legal holds · 0/)).toBeNull();
        expect(screen.queryByText("No active legal holds.")).toBeNull();
        expect(screen.getByText(/HOLD: UNKNOWN/)).toBeTruthy();
      } else {
        expect(screen.queryByText(/Active legal holds · Unavailable/)).toBeNull();
        if (c.options.holds?.length) {
          expect(screen.getByText("Active legal holds · 1")).toBeTruthy();
        }
      }

      if (c.expectExceptUnavailable) {
        expect(screen.getByText(/Deletion exceptions · Unavailable/)).toBeTruthy();
        expect(screen.queryByText(/Deletion exceptions · 0/)).toBeNull();
        expect(screen.queryByText("No active deletion exceptions.")).toBeNull();
        expect(screen.getByText(/EXEMPT: UNKNOWN/)).toBeTruthy();
      } else {
        expect(screen.queryByText(/Deletion exceptions · Unavailable/)).toBeNull();
        if (c.options.exceptions?.length) {
          expect(screen.getByText("Deletion exceptions · 1")).toBeTruthy();
        }
      }

      if (c.expectPolicyUnavailable) {
        fireEvent.click(
          screen.getByRole("button", { name: /Retention policies/i }),
        );
        expect(
          screen.getAllByText(/Retention policies temporarily unavailable/i)
            .length,
        ).toBeGreaterThan(0);
        expect(
          screen.queryByText("No retention policies configured."),
        ).toBeNull();
      }
    }
  });

  it("clears stale data when endpoints fail on refresh and restores cleanly after recovery", async () => {
    let phase: "healthy" | "gov_down" | "audit_down" | "recovered" = "healthy";
    const jsonOk = (data: unknown) =>
      new Response(JSON.stringify({ data }), {
        headers: { "content-type": "application/json" },
      });
    const err503 = (code: string, message: string) =>
      new Response(JSON.stringify({ error: { code, message } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });

    const { Audit, show } = harness({
      onFetch: (path) => {
        if (path === "/api/audit") {
          return phase === "audit_down"
            ? err503("AUDIT_UNAVAILABLE", "Audit store unreachable")
            : jsonOk({ items: [complaintExportRow] });
        }
        if (path === "/api/audit/evidence-policies") {
          return jsonOk({ policies: [samplePolicyRecord] });
        }
        if (path === "/api/audit/legal-holds") {
          return phase === "gov_down"
            ? err503("EVIDENCE_GOVERNANCE_UNAVAILABLE", "Governance trail unavailable")
            : jsonOk({ items: [activeHoldRecord] });
        }
        if (path === "/api/audit/deletion-exceptions") {
          return phase === "gov_down"
            ? err503("EVIDENCE_GOVERNANCE_UNAVAILABLE", "Governance trail unavailable")
            : jsonOk({ items: [activeExceptionRecord] });
        }
        return undefined;
      },
    });
    show(Audit);

    // Phase 1: healthy load shows real records, HOLD, EXEMPT, and counts = 1.
    await screen.findByText("export_complaint_case_view");
    expect(screen.getByText("HOLD")).toBeTruthy();
    expect(screen.getByText("EXEMPT")).toBeTruthy();
    expect(screen.getByText("Active legal holds · 1")).toBeTruthy();
    expect(screen.getByText("Deletion exceptions · 1")).toBeTruthy();

    // Phase 2: governance fails on refresh -> clears stale holds/exceptions & badges, keeps audit row.
    phase = "gov_down";
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    await screen.findByText("Active legal holds · Unavailable");
    expect(screen.getByText("Deletion exceptions · Unavailable")).toBeTruthy();
    expect(screen.getByText("export_complaint_case_view")).toBeTruthy();
    expect(screen.queryByText("HOLD")).toBeNull();
    expect(screen.queryByText("EXEMPT")).toBeNull();
    expect(screen.queryByText("Active legal holds · 1")).toBeNull();
    expect(screen.queryByText("Deletion exceptions · 1")).toBeNull();
    expect(screen.queryByText("Active legal holds · 0")).toBeNull();
    expect(screen.queryByText("Deletion exceptions · 0")).toBeNull();
    expect(screen.getByText("HOLD: UNKNOWN")).toBeTruthy();
    expect(screen.getByText("EXEMPT: UNKNOWN")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    // Phase 3: audit fails while governance recovers -> clears stale audit rows, disables CSV, shows real holds/exceptions.
    phase = "audit_down";
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    await screen.findByText("Active legal holds · 1");
    expect(screen.getByText("Deletion exceptions · 1")).toBeTruthy();
    expect(screen.queryByText("export_complaint_case_view")).toBeNull();
    expect(
      screen.getAllByText(/Audit log temporarily unavailable/i).length,
    ).toBeGreaterThan(0);
    expect(
      (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Phase 4: all endpoints recover -> full healthy state restored.
    phase = "recovered";
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    await screen.findByText("export_complaint_case_view");
    expect(screen.getByText("HOLD")).toBeTruthy();
    expect(screen.getByText("EXEMPT")).toBeTruthy();
    expect(screen.getByText("Active legal holds · 1")).toBeTruthy();
    expect(screen.getByText("Deletion exceptions · 1")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("applies governance 503 updates immediately on refresh even while evidence-policies is still pending", async () => {
    let phase: "healthy" | "refresh" = "healthy";
    const delayedPolicies = createDeferredResponse();
    const jsonOk = (data: unknown) =>
      new Response(JSON.stringify({ data }), {
        headers: { "content-type": "application/json" },
      });
    const err503 = (code: string, message: string) =>
      new Response(JSON.stringify({ error: { code, message } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });

    const { Audit, show } = harness({
      onFetch: (path) => {
        if (path === "/api/audit") {
          return jsonOk({ items: [complaintExportRow] });
        }
        if (path === "/api/audit/evidence-policies") {
          return phase === "refresh"
            ? delayedPolicies.promise
            : jsonOk({ policies: [samplePolicyRecord] });
        }
        if (path === "/api/audit/legal-holds") {
          return phase === "refresh"
            ? err503(
                "EVIDENCE_GOVERNANCE_UNAVAILABLE",
                "Governance trail unavailable",
              )
            : jsonOk({ items: [] });
        }
        if (path === "/api/audit/deletion-exceptions") {
          return phase === "refresh"
            ? err503(
                "EVIDENCE_GOVERNANCE_UNAVAILABLE",
                "Governance trail unavailable",
              )
            : jsonOk({ items: [] });
        }
        return undefined;
      },
    });
    show(Audit);

    await screen.findByText("Active legal holds · 0");
    expect(screen.getByText("Deletion exceptions · 0")).toBeTruthy();
    expect(screen.getByText("No active legal holds.")).toBeTruthy();
    expect(screen.getByText("No active deletion exceptions.")).toBeTruthy();

    phase = "refresh";
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));

    // Assert BEFORE resolving delayedPolicies.
    try {
      await screen.findByText("Active legal holds · Unavailable");
      expect(screen.getByText("Deletion exceptions · Unavailable")).toBeTruthy();
      expect(screen.queryByText("Active legal holds · 0")).toBeNull();
      expect(screen.queryByText("Deletion exceptions · 0")).toBeNull();
      expect(screen.queryByText("No active legal holds.")).toBeNull();
      expect(screen.queryByText("No active deletion exceptions.")).toBeNull();
      expect(screen.getByText("HOLD: UNKNOWN")).toBeTruthy();
      expect(screen.getByText("EXEMPT: UNKNOWN")).toBeTruthy();
      expect(screen.getByText("export_complaint_case_view")).toBeTruthy();
      expect(
        (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    } finally {
      delayedPolicies.resolve(jsonOk({ policies: [samplePolicyRecord] }));
    }
  });

  it("clears stale audit rows and disables CSV export immediately on 503 even while evidence-policies is pending", async () => {
    let phase: "healthy" | "audit_down" = "healthy";
    const delayedPolicies = createDeferredResponse();
    const jsonOk = (data: unknown) =>
      new Response(JSON.stringify({ data }), {
        headers: { "content-type": "application/json" },
      });
    const err503 = (code: string, message: string) =>
      new Response(JSON.stringify({ error: { code, message } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });

    const { Audit, show } = harness({
      onFetch: (path) => {
        if (path === "/api/audit") {
          return phase === "audit_down"
            ? err503("AUDIT_UNAVAILABLE", "Audit store unreachable")
            : jsonOk({ items: [complaintExportRow] });
        }
        if (path === "/api/audit/evidence-policies") {
          return phase === "audit_down"
            ? delayedPolicies.promise
            : jsonOk({ policies: [samplePolicyRecord] });
        }
        if (path === "/api/audit/legal-holds") {
          return jsonOk({ items: [] });
        }
        if (path === "/api/audit/deletion-exceptions") {
          return jsonOk({ items: [] });
        }
        return undefined;
      },
    });
    show(Audit);

    await screen.findByText("export_complaint_case_view");
    expect(
      (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    phase = "audit_down";
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));

    try {
      await waitFor(() =>
        expect(screen.queryByText("export_complaint_case_view")).toBeNull(),
      );
      expect(
        screen.getAllByText(/Audit log temporarily unavailable/i).length,
      ).toBeGreaterThan(0);
      expect(
        (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    } finally {
      delayedPolicies.resolve(jsonOk({ policies: [samplePolicyRecord] }));
    }
  });

  it("ignores stale responses from an earlier refresh sequence", async () => {
    let legalHoldsCall = 0;
    const staleHolds = createDeferredResponse();
    const jsonOk = (data: unknown) =>
      new Response(JSON.stringify({ data }), {
        headers: { "content-type": "application/json" },
      });
    const err503 = (code: string, message: string) =>
      new Response(JSON.stringify({ error: { code, message } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });

    const { Audit, show } = harness({
      onFetch: (path) => {
        if (path === "/api/audit") {
          return jsonOk({ items: [complaintExportRow] });
        }
        if (path === "/api/audit/evidence-policies") {
          return jsonOk({ policies: [samplePolicyRecord] });
        }
        if (path === "/api/audit/legal-holds") {
          legalHoldsCall += 1;
          if (legalHoldsCall === 1) return jsonOk({ items: [] });
          if (legalHoldsCall === 2) return staleHolds.promise;
          return err503(
            "EVIDENCE_GOVERNANCE_UNAVAILABLE",
            "Governance trail unavailable",
          );
        }
        if (path === "/api/audit/deletion-exceptions") {
          return jsonOk({ items: [] });
        }
        return undefined;
      },
    });
    show(Audit);

    await screen.findByText("Active legal holds · 0");

    // Refresh #1 starts slow legal-holds request.
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    await waitFor(() => expect(legalHoldsCall).toBe(2));

    // Refresh #2 immediately fails with 503.
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    await screen.findByText("Active legal holds · Unavailable");

    // Stale Refresh #1 response arrives later and must be ignored.
    staleHolds.resolve(jsonOk({ items: [activeHoldRecord] }));
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.getByText("Active legal holds · Unavailable")).toBeTruthy();
    expect(screen.queryByText("Active legal holds · 1")).toBeNull();
    expect(screen.queryByText("HOLD")).toBeNull();
  });

  it("matches audit_log UUIDs, resource pairs, exception sources, and tenants positively", async () => {
    // 1. Positive: audit_log hold with uppercase UUID subjectId and uppercase v4 UUID tenantId,
    //    plus audit_log exception with regulatory_request/REQ-1 source, match export_complaint_case_view.
    const { Audit: AuditPositive, show: showPositive } = harness({
      query: `auditId=${complaintExportRow.auditId}`,
      rows: [complaintExportRow],
      holds: [
        {
          ...activeHoldRecord,
          family: "audit_log",
          subjectId: complaintExportRow.auditId.toUpperCase(),
          tenantId: TEST_TENANT_ID.toUpperCase(),
        },
      ],
      exceptions: [activeExceptionRecord],
      policies: [samplePolicyRecord],
    });
    showPositive(AuditPositive);
    await screen.findByText("export_complaint_case_view");
    expect(screen.getByText("Active legal holds · 1")).toBeTruthy();
    expect(screen.getByText("Deletion exceptions · 1")).toBeTruthy();
    expect(screen.getByText("HOLD")).toBeTruthy();
    expect(screen.getByText("EXEMPT")).toBeTruthy();

    // 2. Positive: direct family===resourceType && subjectId===resourceId, and sourceResourceType===resourceType && sourceResourceId===resourceId
    cleanup();
    const reportRow = {
      auditId: "33333333-4444-4555-8666-777777777777",
      moduleName: "reporting-filing",
      actionName: "issue_report_artifact_download",
      resourceType: "report_artifact",
      resourceId: "artifact-001",
      tenantId: TEST_TENANT_ID,
      actorId: "admin-1",
      actorType: "platform_admin",
      requestId: "req-report-001",
      createdAt: "2026-12-29T04:01:00Z",
    };
    const { Audit: AuditSource, show: showSource } = harness({
      rows: [reportRow, complaintExportRow],
      holds: [
        {
          ...activeHoldRecord,
          holdId: "hold-report-001",
          family: "report_artifact",
          subjectId: "artifact-001",
          tenantId: TEST_TENANT_ID,
        },
      ],
      exceptions: [
        {
          ...activeExceptionRecord,
          exceptionId: "delex-source-001",
          family: "report_artifact",
          subjectId: "other-artifact",
          sourceResourceType: "audit_log",
          sourceResourceId: complaintExportRow.auditId.toUpperCase(),
          tenantId: TEST_TENANT_ID,
        },
      ],
      policies: [samplePolicyRecord],
    });
    showSource(AuditSource);
    await screen.findByText("issue_report_artifact_download");
    expect(screen.getAllByText("HOLD")).toHaveLength(1);
    expect(screen.getAllByText("EXEMPT")).toHaveLength(1);
  });

  it("rejects mismatched governance families, tenants, and non-audit_log UUID case differences", async () => {
    const reportRow = {
      auditId: "33333333-4444-4555-8666-777777777777",
      moduleName: "reporting-filing",
      actionName: "issue_report_artifact_download",
      resourceType: "report_artifact",
      resourceId: "artifact-001",
      tenantId: TEST_TENANT_ID,
      actorId: "admin-1",
      actorType: "platform_admin",
      requestId: "req-report-001",
      createdAt: "2026-12-29T04:01:00Z",
    };

    // Unrelated report_artifact sharing resourceId CASE-TEST must NOT attach HOLD/EXEMPT.
    const { Audit: AuditUnrelated, show: showUnrelated } = harness({
      query: `auditId=${complaintExportRow.auditId}`,
      rows: [complaintExportRow],
      holds: [
        {
          ...activeHoldRecord,
          holdId: "hold-unrelated-001",
          family: "report_artifact",
          subjectId: "CASE-TEST",
          tenantId: TEST_TENANT_ID,
        },
      ],
      exceptions: [
        {
          ...activeExceptionRecord,
          exceptionId: "delex-unrelated-001",
          family: "report_artifact",
          subjectId: "CASE-TEST",
          sourceResourceType: "regulatory_request",
          sourceResourceId: "CASE-TEST",
          tenantId: TEST_TENANT_ID,
        },
      ],
      policies: [samplePolicyRecord],
    });
    showUnrelated(AuditUnrelated);
    await screen.findByText("export_complaint_case_view");
    expect(screen.getByText("Active legal holds · 1")).toBeTruthy();
    expect(screen.getByText("Deletion exceptions · 1")).toBeTruthy();
    expect(screen.queryByText("HOLD")).toBeNull();
    expect(screen.queryByText("EXEMPT")).toBeNull();

    // Different tenant, opaque tenant case mismatch, v7 UUID tenant case mismatch,
    // and non-audit_log family UUID subject case mismatch.
    const v7Tenant = "AAAAAAAA-AAAA-7AAA-8AAA-AAAAAAAAAAAA";
    const nonAuditUuid = "ABCDEFAB-CDEF-4ABC-8ABC-ABCDEFABCDEF";
    const tenantCases = [
      {
        row: { ...complaintExportRow, tenantId: TEST_TENANT_ID },
        hold: { ...activeHoldRecord, tenantId: OTHER_TENANT_ID },
        exception: { ...activeExceptionRecord, tenantId: OTHER_TENANT_ID },
      },
      {
        row: { ...complaintExportRow, tenantId: "tenant-a" },
        hold: { ...activeHoldRecord, tenantId: "Tenant-A" },
        exception: { ...activeExceptionRecord, tenantId: "Tenant-A" },
      },
      {
        row: { ...complaintExportRow, tenantId: v7Tenant.toLowerCase() },
        hold: { ...activeHoldRecord, tenantId: v7Tenant },
        exception: { ...activeExceptionRecord, tenantId: v7Tenant },
      },
      {
        row: {
          ...reportRow,
          resourceId: nonAuditUuid.toLowerCase(),
          tenantId: TEST_TENANT_ID,
        },
        hold: {
          ...activeHoldRecord,
          family: "report_artifact",
          subjectId: nonAuditUuid,
          tenantId: TEST_TENANT_ID,
        },
        exception: {
          ...activeExceptionRecord,
          family: "report_artifact",
          subjectId: nonAuditUuid,
          sourceResourceType: "report_artifact",
          sourceResourceId: nonAuditUuid,
          tenantId: TEST_TENANT_ID,
        },
      },
    ];
    for (const tc of tenantCases) {
      cleanup();
      const { Audit: AuditNeg, show: showNeg } = harness({
        rows: [tc.row],
        holds: [tc.hold],
        exceptions: [tc.exception],
        policies: [samplePolicyRecord],
      });
      showNeg(AuditNeg);
      await screen.findByText(String(tc.row.actionName));
      expect(screen.queryByText("HOLD")).toBeNull();
      expect(screen.queryByText("EXEMPT")).toBeNull();
    }
  }, 15_000);

  it("clears prior zero governance counts and empty copy while both governance responses are delayed on refresh", async () => {
    let phase: "initial" | "refresh" = "initial";
    const delayedHolds = createDeferredResponse();
    const delayedExceptions = createDeferredResponse();
    const jsonOk = (data: unknown) =>
      new Response(JSON.stringify({ data }), {
        headers: { "content-type": "application/json" },
      });

    const { Audit, show } = harness({
      onFetch: (path) => {
        if (path === "/api/audit") {
          return jsonOk({ items: [complaintExportRow] });
        }
        if (path === "/api/audit/evidence-policies") {
          return jsonOk({ policies: [samplePolicyRecord] });
        }
        if (path === "/api/audit/legal-holds") {
          return phase === "refresh"
            ? delayedHolds.promise
            : jsonOk({ items: [] });
        }
        if (path === "/api/audit/deletion-exceptions") {
          return phase === "refresh"
            ? delayedExceptions.promise
            : jsonOk({ items: [] });
        }
        return undefined;
      },
    });
    show(Audit);

    await screen.findByText("Active legal holds · 0");
    expect(screen.getByText("Deletion exceptions · 0")).toBeTruthy();
    expect(screen.getByText("No active legal holds.")).toBeTruthy();
    expect(screen.getByText("No active deletion exceptions.")).toBeTruthy();

    phase = "refresh";
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));

    try {
      await screen.findByText("Active legal holds · Loading…");
      expect(screen.getByText("Deletion exceptions · Loading…")).toBeTruthy();
      expect(screen.getByText("export_complaint_case_view")).toBeTruthy();
      expect(
        (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      expect(screen.queryByText("Active legal holds · 0")).toBeNull();
      expect(screen.queryByText("Deletion exceptions · 0")).toBeNull();
      expect(screen.queryByText("No active legal holds.")).toBeNull();
      expect(screen.queryByText("No active deletion exceptions.")).toBeNull();
      expect(screen.getByText("HOLD: CHECKING")).toBeTruthy();
      expect(screen.getByText("EXEMPT: CHECKING")).toBeTruthy();

      fireEvent.click(
        screen.getByRole("button", { name: /Active legal holds/i }),
      );
      expect(screen.queryByText("No active legal holds.")).toBeNull();
      expect(screen.getByText(/Status is unconfirmed/i)).toBeTruthy();

      fireEvent.click(
        screen.getByRole("button", { name: /Deletion exceptions/i }),
      );
      expect(screen.queryByText("No active deletion exceptions.")).toBeNull();
      expect(screen.getByText(/Status is unconfirmed/i)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /^Audit log/i }));
    } finally {
      delayedHolds.resolve(jsonOk({ items: [activeHoldRecord] }));
      delayedExceptions.resolve(jsonOk({ items: [activeExceptionRecord] }));
    }

    await screen.findByText("Active legal holds · 1");
    expect(screen.getByText("Deletion exceptions · 1")).toBeTruthy();
    expect(screen.getByText("HOLD")).toBeTruthy();
    expect(screen.getByText("EXEMPT")).toBeTruthy();
  });

  it("handles single delayed governance response independently across success and 503", async () => {
    let phase: "initial" | "refresh_one_delayed" | "refresh_other_delayed" =
      "initial";
    const delayedHolds = createDeferredResponse();
    const delayedExceptions = createDeferredResponse();
    const jsonOk = (data: unknown) =>
      new Response(JSON.stringify({ data }), {
        headers: { "content-type": "application/json" },
      });
    const err503 = (code: string, message: string) =>
      new Response(JSON.stringify({ error: { code, message } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });

    const { Audit, show } = harness({
      onFetch: (path) => {
        if (path === "/api/audit") {
          return jsonOk({ items: [complaintExportRow] });
        }
        if (path === "/api/audit/evidence-policies") {
          return jsonOk({ policies: [samplePolicyRecord] });
        }
        if (path === "/api/audit/legal-holds") {
          if (phase === "refresh_one_delayed") return delayedHolds.promise;
          if (phase === "refresh_other_delayed") {
            return jsonOk({ items: [activeHoldRecord] });
          }
          return jsonOk({ items: [] });
        }
        if (path === "/api/audit/deletion-exceptions") {
          if (phase === "refresh_one_delayed") {
            return jsonOk({ items: [activeExceptionRecord] });
          }
          if (phase === "refresh_other_delayed") return delayedExceptions.promise;
          return jsonOk({ items: [] });
        }
        return undefined;
      },
    });
    show(Audit);

    await screen.findByText("Active legal holds · 0");

    // Round 1: holds delayed while exceptions settles 200 with 1 record; holds then fails 503.
    phase = "refresh_one_delayed";
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));

    try {
      await screen.findByText("Deletion exceptions · 1");
      expect(screen.getByText("EXEMPT")).toBeTruthy();
      expect(screen.getByText("Active legal holds · Loading…")).toBeTruthy();
      expect(screen.queryByText("Active legal holds · 0")).toBeNull();
      expect(screen.queryByText("No active legal holds.")).toBeNull();
      expect(screen.getByText("HOLD: CHECKING")).toBeTruthy();
    } finally {
      delayedHolds.resolve(
        err503(
          "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          "Governance trail unavailable",
        ),
      );
    }

    await screen.findByText("Active legal holds · Unavailable");
    expect(screen.getByText("Deletion exceptions · 1")).toBeTruthy();
    expect(screen.getByText("HOLD: UNKNOWN")).toBeTruthy();
    expect(screen.getByText("EXEMPT")).toBeTruthy();

    // Round 2: exceptions delayed while holds recovers 200 with 1 record; exceptions then fails 503.
    phase = "refresh_other_delayed";
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));

    try {
      await screen.findByText("Active legal holds · 1");
      expect(screen.getByText("HOLD")).toBeTruthy();
      expect(screen.getByText("Deletion exceptions · Loading…")).toBeTruthy();
      expect(screen.queryByText("Deletion exceptions · 1")).toBeNull();
      expect(screen.getByText("EXEMPT: CHECKING")).toBeTruthy();
    } finally {
      delayedExceptions.resolve(
        err503(
          "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          "Governance trail unavailable",
        ),
      );
    }

    await screen.findByText("Deletion exceptions · Unavailable");
    expect(screen.getByText("Active legal holds · 1")).toBeTruthy();
    expect(screen.getByText("HOLD")).toBeTruthy();
    expect(screen.getByText("EXEMPT: UNKNOWN")).toBeTruthy();
  });

  it("matches uppercase hex UUID auditId URL context across 503 and recovered 200 while keeping opaque IDs and intersections strict", async () => {
    let govAvailable = false;
    const browser = browserDownloads();
    const jsonOk = (data: unknown) =>
      new Response(JSON.stringify({ data }), {
        headers: { "content-type": "application/json" },
      });
    const err503 = () =>
      new Response(
        JSON.stringify({
          error: {
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
            message: "Governance trail unavailable",
          },
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );

    const { Audit, show } = harness({
      query: `auditId=${HEX_COMPLAINT_AUDIT_ID.toUpperCase()}&resourceType=complaint_case&resourceId=CASE-TEST`,
      onFetch: (path) => {
        if (path === "/api/audit") {
          return jsonOk({ items: [complaintExportRow] });
        }
        if (path === "/api/audit/evidence-policies") {
          return jsonOk({ policies: [samplePolicyRecord] });
        }
        if (path === "/api/audit/legal-holds") {
          return govAvailable
            ? jsonOk({ items: [activeHoldRecord] })
            : err503();
        }
        if (path === "/api/audit/deletion-exceptions") {
          return govAvailable
            ? jsonOk({ items: [activeExceptionRecord] })
            : err503();
        }
        return undefined;
      },
    });
    show(Audit);

    // Under dual 503: audit row must remain visible, CSV enabled, governance unavailable.
    await screen.findByText("export_complaint_case_view");
    expect(screen.queryByText("No Matching Audit Records")).toBeNull();
    expect(screen.getByText(/All 1/)).toBeTruthy();
    expect(screen.getByText("HOLD: UNKNOWN")).toBeTruthy();
    expect(screen.getByText("EXEMPT: UNKNOWN")).toBeTruthy();
    const exportButton = screen.getByRole("button", {
      name: "Export CSV",
    }) as HTMLButtonElement;
    expect(exportButton.disabled).toBe(false);
    fireEvent.click(exportButton);
    expect(browser.downloads).toHaveLength(1);
    const csv = await readBlob(browser.blobs[0]);
    expect(csv).toContain(HEX_COMPLAINT_AUDIT_ID);

    // After recovery: still visible, governance counts and badges show 1.
    govAvailable = true;
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    await screen.findByText("Active legal holds · 1");
    expect(screen.getByText("Deletion exceptions · 1")).toBeTruthy();
    expect(screen.getByText("export_complaint_case_view")).toBeTruthy();
    expect(screen.getByText("HOLD")).toBeTruthy();
    expect(screen.getByText("EXEMPT")).toBeTruthy();

    // Negative 1: opaque auditId case mismatch must still yield No Matching Audit Records.
    cleanup();
    const { Audit: AuditOpaque, show: showOpaque } = harness({
      query: "auditId=AUDIT-VISIBLE&resourceType=tenant_invoice&resourceId=invoice-1",
      rows: auditRows,
    });
    showOpaque(AuditOpaque);
    await screen.findByText("No Matching Audit Records");
    expect(
      (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Negative 2: uppercase UUID auditId with mismatched resourceId must still intersect strictly.
    cleanup();
    const { Audit: AuditMismatchRes, show: showMismatchRes } = harness({
      query: `auditId=${HEX_COMPLAINT_AUDIT_ID.toUpperCase()}&resourceType=complaint_case&resourceId=CASE-OTHER`,
      rows: [complaintExportRow],
    });
    showMismatchRes(AuditMismatchRes);
    await screen.findByText("No Matching Audit Records");
    expect(
      (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Negative 3: uppercase UUID auditId with mismatched resourceType must still intersect strictly.
    cleanup();
    const { Audit: AuditMismatchType, show: showMismatchType } = harness({
      query: `auditId=${HEX_COMPLAINT_AUDIT_ID.toUpperCase()}&resourceType=other_type&resourceId=CASE-TEST`,
      rows: [complaintExportRow],
    });
    showMismatchType(AuditMismatchType);
    await screen.findByText("No Matching Audit Records");
    expect(
      (screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});
