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
  DriverFeePlanRecord,
  PlatformPricingRuleRecord,
  ProductRuleCatalog,
  PublishDriverFeePlanCommand,
} from "@drts/contracts";
import * as canvas from "@drts/ui-web";
import { ApiClient } from "@drts/api-client";
import { t as translate, type Locale } from "../../lib/translations";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";

const appRoot = resolve(__dirname, "../..");

let activeClient: ApiClient;
let locale: Locale = "zh";
let currentPathname = "/pricing";
let currentSearch = "tab=driver";
let activeAuthority = {
  actorId: "pa-pricing-manager-01",
  scopes: ["platform:read", "platform:write", "billing:write"],
};

const tt = (key: string, params?: Record<string, string | number>) =>
  translate(key, locale, params);

function loadPricingPage() {
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/ui-web": canvas,
    "next/navigation": {
      usePathname: () => currentPathname,
      useSearchParams: () => new URLSearchParams(currentSearch),
    },
    "@/components/assistant/route-context": {
      usePlatformAdminAssistantPage: () => {},
    },
    "@/lib/admin-client": {
      usePlatformAdminClient: () => activeClient,
      formatDateTime: (value?: string | null) => value ?? "—",
    },
    "@/lib/platform-admin-authority": {
      usePlatformAdminAuthority: () => activeAuthority,
    },
    "@/lib/i18n": {
      useTranslation: () => ({ locale, t: tt }),
    },
  });

  return load<{ default: React.ComponentType }>(
    resolve(appRoot, "app/pricing/page.tsx"),
  ).default;
}

const SAMPLE_CATALOG: ProductRuleCatalog = {
  phase1ServiceBuckets: [
    "standard_taxi",
    "business_dispatch",
    "airport_transfer",
    "wheelchair",
  ],
  pricingAuthority: {
    canonicalQuotedFareSource: "platform_pricing_rule",
    canonicalPricingRuleVersion: "2026.04",
    tenantCanSetQuotedFare: false,
    partnerCanSetQuotedFare: false,
    manualOverrideActorTypes: ["platform_admin", "ops_user"],
    manualOverrideRequiredFields: ["actor", "reason", "traceId"],
  },
} as unknown as ProductRuleCatalog;

const INITIAL_RULES: PlatformPricingRuleRecord[] = [
  {
    ruleId: "rule-demo-001",
    ruleName: "Standard Service Fee",
    version: "2026.04",
    serviceFeeBps: 1500,
    reimbursementMode: "platform_funded",
    applicableTo: "all",
    status: "active",
    effectiveFrom: "2026-04-01T00:00:00.000Z",
    effectiveTo: null,
    notes: "Baseline",
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
    publishedAt: "2026-04-01T00:00:00.000Z",
    publishedBy: "pa-seed",
    publishReason: "Initial seed",
  },
];

function createDriverFeePlanHarness(initialPlans?: DriverFeePlanRecord[]) {
  const plans: DriverFeePlanRecord[] = initialPlans
    ? initialPlans.map((plan) => ({ ...plan }))
    : [
        {
          feePlanId: "fee-plan-seed-001",
          planName: "Standard Driver Fee Plan",
          version: "df_v01",
          serviceFeeBps: 1500,
          reimbursementMode: "platform_funded",
          status: "published",
          publishedAt: "2026-04-01T00:00:00.000Z",
        },
      ];

  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let nextPublishError: {
    status: number;
    code: string;
    message: string;
  } | null = null;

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
    const path = url.pathname.replace(/^\/control-plane-proxy/, "/api");
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      init?.body && typeof init.body === "string"
        ? JSON.parse(init.body)
        : undefined;

    requests.push({ method, path, body });

    if (method === "GET" && path === "/api/platform-admin/pricing-rules") {
      return Response.json(
        {
          data: { items: INITIAL_RULES },
          meta: { requestId: "req-rules" },
        },
        { status: 200 },
      );
    }

    if (method === "GET" && path === "/api/driver-fee-plans") {
      return Response.json(
        {
          data: { items: plans.map((plan) => ({ ...plan })) },
          meta: { requestId: "req-driver-plans" },
        },
        { status: 200 },
      );
    }

    if (method === "POST" && path === "/api/driver-fee-plans/publish") {
      if (nextPublishError) {
        const failure = nextPublishError;
        nextPublishError = null;
        return Response.json(
          {
            error: {
              code: failure.code,
              message: failure.message,
            },
          },
          { status: failure.status },
        );
      }

      const command = body as PublishDriverFeePlanCommand;
      if (!command?.planName?.trim()) {
        return Response.json(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: "planName must not be blank.",
            },
          },
          { status: 400 },
        );
      }
      if (!command?.version?.trim()) {
        return Response.json(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: "version must not be blank.",
            },
          },
          { status: 400 },
        );
      }
      const duplicate = plans.find(
        (plan) =>
          plan.planName === command.planName &&
          plan.version === command.version,
      );
      if (duplicate) {
        return Response.json(
          {
            error: {
              code: "FEE_PLAN_IMMUTABLE",
              message: "Published driver fee plan versions are immutable.",
            },
          },
          { status: 409 },
        );
      }

      const published: DriverFeePlanRecord = {
        feePlanId: `fee-plan-${plans.length + 1}`,
        planName: command.planName,
        version: command.version,
        serviceFeeBps: command.serviceFeeBps,
        reimbursementMode: command.reimbursementMode,
        status: "published",
        publishedAt: "2026-12-09T14:00:00.000Z",
      };
      plans.unshift(published);
      return Response.json(
        {
          data: published,
          meta: { requestId: "req-publish-driver-plan" },
        },
        { status: 201 },
      );
    }

    if (method === "GET" && path === "/api/product-rule/catalog") {
      return Response.json(
        {
          data: SAMPLE_CATALOG,
          meta: { requestId: "req-catalog" },
        },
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
    plans,
    requests,
    fetchImpl,
    failNextPublish(error: { status: number; code: string; message: string }) {
      nextPublishError = error;
    },
  };
}

async function waitForWorkspaceLoaded() {
  await waitFor(() => {
    expect(screen.queryByText(tt("pricing.loadingWorkspace"))).toBeNull();
  });
}

describe("ADMIN-PRICING-DRIVER-FEE-SUBSIDY-PUBLISH-20261209: Driver fee plan publish", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    locale = "zh";
    currentPathname = "/pricing";
    currentSearch = "tab=driver";
    activeAuthority = {
      actorId: "pa-pricing-manager-01",
      scopes: ["platform:read", "platform:write", "billing:write"],
    };
    window.history.replaceState(
      null,
      "",
      `${currentPathname}?${currentSearch}`,
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("enables driver fee plan publish directly via POST /api/driver-fee-plans/publish with trimmed contract, readback, and audit receipt", async () => {
    const harness = createDriverFeePlanHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PricingPage = loadPricingPage();
    render(React.createElement(PricingPage));
    await waitForWorkspaceLoaded();

    const publishButton = screen.getByRole("button", {
      name: tt("pricing.action.publishDriverPlan"),
    }) as HTMLButtonElement;
    expect(publishButton.disabled).toBe(false);

    expect(
      screen.queryByText(
        tt("pricing.banner.publishUnsupported.title", {
          action: tt("pricing.action.publishDriverPlan"),
        }),
      ),
    ).toBeNull();

    fireEvent.click(publishButton);
    const modalForm = screen
      .getByRole("button", { name: tt("pricing.confirmPublish") })
      .closest("form")!;

    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.planName")),
      {
        target: { value: "  Business Driver Fee Plan  " },
      },
    );
    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.version")),
      {
        target: { value: "  df_v02  " },
      },
    );
    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.serviceFeeBps")),
      {
        target: { value: "1850" },
      },
    );
    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.reimbMode")),
      {
        target: { value: "mixed" },
      },
    );

    fireEvent.click(
      within(modalForm).getByRole("button", {
        name: tt("pricing.confirmPublish"),
      }),
    );

    await waitFor(() => {
      expect(screen.getAllByText("df_v02").length).toBeGreaterThan(0);
    });

    const publishRequests = harness.requests.filter(
      (req) =>
        req.method === "POST" && req.path === "/api/driver-fee-plans/publish",
    );
    expect(publishRequests).toHaveLength(1);
    expect(publishRequests[0]!.body).toEqual({
      planName: "Business Driver Fee Plan",
      version: "df_v02",
      serviceFeeBps: 1850,
      reimbursementMode: "mixed",
    });

    // Canonical readback ran after publish.
    const getPlanRequests = harness.requests.filter(
      (req) => req.method === "GET" && req.path === "/api/driver-fee-plans",
    );
    expect(getPlanRequests.length).toBeGreaterThanOrEqual(2);

    // Receipt banner displays canonical published plan details.
    expect(screen.getByText(tt("pricing.banner.receipt.title"))).toBeTruthy();
    expect(screen.getByText(/Business Driver Fee Plan.*df_v02.*1850 bps/)).toBeTruthy();
  });

  it("stages a local driver plan draft for side-by-side comparison and prefills the publish modal until published or cleared", async () => {
    const harness = createDriverFeePlanHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PricingPage = loadPricingPage();
    render(React.createElement(PricingPage));
    await waitForWorkspaceLoaded();

    // Open draft staging modal from header.
    fireEvent.click(
      screen.getByRole("button", {
        name: tt("pricing.action.createDriverDraft"),
      }),
    );

    const draftForm = screen
      .getByRole("button", { name: tt("pricing.driverModal.stageAction") })
      .closest("form")!;

    fireEvent.change(
      within(draftForm).getByLabelText(tt("pricing.form.planName")),
      {
        target: { value: "Standard Driver Fee Plan" },
      },
    );
    fireEvent.change(
      within(draftForm).getByLabelText(tt("pricing.form.version")),
      {
        target: { value: "df_v03-candidate" },
      },
    );
    fireEvent.change(
      within(draftForm).getByLabelText(tt("pricing.form.serviceFeeBps")),
      {
        target: { value: "1250" },
      },
    );
    fireEvent.change(
      within(draftForm).getByLabelText(tt("pricing.form.reimbMode")),
      {
        target: { value: "mixed" },
      },
    );

    fireEvent.click(
      within(draftForm).getByRole("button", {
        name: tt("pricing.driverModal.stageAction"),
      }),
    );

    // Staging is local-only: no POST fired, draft queue displays candidate, no receipt shown.
    expect(
      harness.requests.filter((req) => req.method === "POST"),
    ).toHaveLength(0);
    expect(screen.getByText("df_v03-candidate")).toBeTruthy();
    expect(screen.getByText(tt("pricing.driverDraft.localNote"))).toBeTruthy();
    expect(screen.queryByText(tt("pricing.banner.receipt.title"))).toBeNull();

    // Opening publish modal prefills from the staged draft.
    fireEvent.click(
      screen.getByRole("button", {
        name: tt("pricing.action.publishDriverPlan"),
      }),
    );
    const publishForm = screen
      .getByRole("button", { name: tt("pricing.confirmPublish") })
      .closest("form")!;
    expect(
      (
        within(publishForm).getByLabelText(
          tt("pricing.form.version"),
        ) as HTMLInputElement
      ).value,
    ).toBe("df_v03-candidate");
    expect(
      (
        within(publishForm).getByLabelText(
          tt("pricing.form.serviceFeeBps"),
        ) as HTMLInputElement
      ).value,
    ).toBe("1250");

    fireEvent.click(
      within(publishForm).getByRole("button", {
        name: tt("pricing.confirmPublish"),
      }),
    );

    await waitFor(() => {
      expect(screen.getByText(tt("pricing.banner.receipt.title"))).toBeTruthy();
    });

    // Staged draft is cleared after canonical publish readback.
    expect(screen.queryByText(tt("pricing.driverDraft.localNote"))).toBeNull();
    expect(harness.plans[0]).toMatchObject({
      planName: "Standard Driver Fee Plan",
      version: "df_v03-candidate",
      serviceFeeBps: 1250,
      reimbursementMode: "mixed",
      status: "published",
    });
  });

  it("surfaces 409 FEE_PLAN_IMMUTABLE and 503 publish errors honestly without fabricating published plans or receipts", async () => {
    const harness = createDriverFeePlanHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PricingPage = loadPricingPage();
    render(React.createElement(PricingPage));
    await waitForWorkspaceLoaded();

    // 1. Duplicate (planName, version) triggers inline warning and 409 from API.
    fireEvent.click(
      screen.getByRole("button", {
        name: tt("pricing.action.publishDriverPlan"),
      }),
    );
    const modalForm = screen
      .getByRole("button", { name: tt("pricing.confirmPublish") })
      .closest("form")!;

    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.planName")),
      {
        target: { value: "Standard Driver Fee Plan" },
      },
    );
    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.version")),
      {
        target: { value: "df_v01" },
      },
    );

    expect(
      within(modalForm).getByText(
        tt("pricing.driverModal.duplicateWarningTitle"),
      ),
    ).toBeTruthy();

    fireEvent.click(
      within(modalForm).getByRole("button", {
        name: tt("pricing.confirmPublish"),
      }),
    );

    await waitFor(() => {
      expect(
        within(modalForm).getByText(
          /Published driver fee plan versions are immutable/i,
        ),
      ).toBeTruthy();
    });
    expect(screen.queryByText(tt("pricing.banner.receipt.title"))).toBeNull();
    expect(harness.plans).toHaveLength(1);

    // 2. Upstream 503 failure keeps modal open and shows error without mutating state.
    harness.failNextPublish({
      status: 503,
      code: "DRIVER_FEE_PLANS_CANONICAL_READ_UNAVAILABLE",
      message: "Driver fee plan canonical read could not be completed.",
    });
    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.version")),
      {
        target: { value: "df_v04" },
      },
    );
    fireEvent.click(
      within(modalForm).getByRole("button", {
        name: tt("pricing.confirmPublish"),
      }),
    );

    await waitFor(() => {
      expect(
        within(modalForm).getByText(
          /Driver fee plan canonical read could not be completed/i,
        ),
      ).toBeTruthy();
    });
    expect(screen.queryByText(tt("pricing.banner.receipt.title"))).toBeNull();
    expect(harness.plans).toHaveLength(1);
  });

  it("surfaces 403 insufficient-permission publish errors honestly without mutating state", async () => {
    const harness = createDriverFeePlanHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PricingPage = loadPricingPage();
    render(React.createElement(PricingPage));
    await waitForWorkspaceLoaded();

    harness.failNextPublish({
      status: 403,
      code: "INSUFFICIENT_SCOPE",
      message: "Missing required scope billing:write to publish fee plans.",
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: tt("pricing.action.publishDriverPlan"),
      }),
    );
    const modalForm = screen
      .getByRole("button", { name: tt("pricing.confirmPublish") })
      .closest("form")!;

    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.version")),
      {
        target: { value: "df_v05" },
      },
    );
    fireEvent.click(
      within(modalForm).getByRole("button", {
        name: tt("pricing.confirmPublish"),
      }),
    );

    await waitFor(() => {
      expect(
        within(modalForm).getByText(
          /Missing required scope billing:write to publish fee plans/i,
        ),
      ).toBeTruthy();
    });
    expect(screen.queryByText(tt("pricing.banner.receipt.title"))).toBeNull();
    expect(harness.plans).toHaveLength(1);

    const publishRequests = harness.requests.filter(
      (req) =>
        req.method === "POST" && req.path === "/api/driver-fee-plans/publish",
    );
    expect(publishRequests).toHaveLength(1);
  });

  it("rejects invalid bps values client-side without issuing POST /api/driver-fee-plans/publish", async () => {
    const harness = createDriverFeePlanHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PricingPage = loadPricingPage();
    render(React.createElement(PricingPage));
    await waitForWorkspaceLoaded();

    fireEvent.click(
      screen.getByRole("button", {
        name: tt("pricing.action.publishDriverPlan"),
      }),
    );
    const modalForm = screen
      .getByRole("button", { name: tt("pricing.confirmPublish") })
      .closest("form")!;

    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.version")),
      {
        target: { value: "df_invalid_bps" },
      },
    );
    fireEvent.change(
      within(modalForm).getByLabelText(tt("pricing.form.serviceFeeBps")),
      {
        target: { value: "10050" },
      },
    );

    fireEvent.submit(modalForm);

    expect(
      within(modalForm).getByText(tt("pricing.driverModal.validationFeeBps")),
    ).toBeTruthy();
    expect(
      harness.requests.filter((req) => req.method === "POST"),
    ).toHaveLength(0);
  });

  it("keeps subsidy publish honestly disabled with unsupported warning banner while no subsidy publish API exists", async () => {
    currentSearch = "tab=subsidy";
    window.history.replaceState(
      null,
      "",
      `${currentPathname}?${currentSearch}`,
    );

    const harness = createDriverFeePlanHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PricingPage = loadPricingPage();
    render(React.createElement(PricingPage));
    await waitForWorkspaceLoaded();

    const createSubsidyButton = screen.getByRole("button", {
      name: tt("pricing.action.createSubsidyDraft"),
    }) as HTMLButtonElement;
    const publishSubsidyButton = screen.getByRole("button", {
      name: tt("pricing.action.publishSubsidyRule"),
    }) as HTMLButtonElement;

    expect(createSubsidyButton.disabled).toBe(true);
    expect(publishSubsidyButton.disabled).toBe(true);
    expect(
      screen.getByText(
        tt("pricing.banner.publishUnsupported.title", {
          action: tt("pricing.action.publishSubsidyRule"),
        }),
      ),
    ).toBeTruthy();
  });

  it("preserves passenger pricing tab publish gating when no passenger draft exists", async () => {
    currentSearch = "tab=passenger";
    window.history.replaceState(
      null,
      "",
      `${currentPathname}?${currentSearch}`,
    );

    const harness = createDriverFeePlanHarness();
    vi.stubGlobal("fetch", harness.fetchImpl);
    activeClient = new ApiClient({ baseUrl: "http://localhost" });

    const PricingPage = loadPricingPage();
    render(React.createElement(PricingPage));
    await waitForWorkspaceLoaded();

    const publishButton = screen.getByRole("button", {
      name: tt("common.publish"),
    }) as HTMLButtonElement;
    expect(publishButton.disabled).toBe(true);
    expect(
      screen.queryByText(tt("pricing.banner.publishUnsupported.body")),
    ).toBeNull();
  });
});
