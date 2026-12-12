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
import type {
  DispatchExclusivityRecord,
  DriverRegistryRecord,
  VehicleContractRecord,
  VehicleRegistryRecord,
} from "@drts/contracts";
import * as canvas from "@drts/ui-web";
import * as apiClientModule from "@drts/api-client";
import { ApiClient } from "@drts/api-client";
import * as lucideReact from "lucide-react";
import { t as translate, type Locale } from "../../lib/translations";
import type { PlatformAdminAuthority } from "../../lib/platform-admin-identity";
import {
  getPsrReviewer,
  isSupplySubmissionOwnedByReviewer,
} from "../../app/supply-review/supply-review-shared";
import { buildBlockedDriversCsv } from "../../app/fleet/fleet-governance";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";

const appRoot = resolve(__dirname, "../..");

let activeClient: ApiClient;
let activeAuthority: PlatformAdminAuthority = {
  actorId: "pa-reviewer-alice",
  scopes: ["foundation:read", "foundation:write"],
};
let activePathname = "/";
let activeSearchParams = new URLSearchParams();
let locale: Locale = "en";

const tt = (key: string, params?: Record<string, string | number>) =>
  translate(key, locale, params);

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({
      data,
      meta: { requestId: "req-test-001", timestamp: "2026-12-12T02:00:00.000Z" },
    }),
    {
      status,
      headers: { "content-type": "application/json" },
    },
  );
}

function LinkStub({
  href,
  children,
  ...rest
}: {
  href: string;
  children: React.ReactNode;
}) {
  return React.createElement("a", { href, ...rest }, children);
}

function loadSupplyReviewQueuePage() {
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/ui-web": canvas,
    "@drts/api-client": apiClientModule,
    "next/link": {
      __esModule: true,
      default: LinkStub,
    },
    "next/navigation": {
      useRouter: () => ({
        push: vi.fn(),
      }),
    },
    "@/lib/admin-client": {
      usePlatformAdminClient: () => activeClient,
    },
    "@/lib/platform-admin-authority": {
      usePlatformAdminAuthority: () => activeAuthority,
    },
    "@/lib/i18n": {
      useTranslation: () => ({ locale, t: tt }),
    },
  });

  return load<{ default: React.ComponentType }>(
    resolve(appRoot, "app/supply-review/page.tsx"),
  ).default;
}

function loadFleetPage() {
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/ui-web": canvas,
    "@drts/api-client": apiClientModule,
    "next/navigation": {
      useSearchParams: () => activeSearchParams,
    },
    "@/lib/admin-client": {
      usePlatformAdminClient: () => activeClient,
      formatDateTime: (value?: string | null) => value ?? "—",
    },
    "@/lib/platform-admin-authority": {
      usePlatformAdminAuthority: () => activeAuthority,
    },
    "@/lib/runtime-config": {
      getRuntimeOpsConsoleOrigin: () => "https://ops.drts.example",
    },
    "@/lib/i18n": {
      useTranslation: () => ({ locale, t: tt }),
    },
  });

  return load<{ default: React.ComponentType }>(
    resolve(appRoot, "app/fleet/page.tsx"),
  ).default;
}

function loadAdminShell() {
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/ui-web": canvas,
    "@drts/api-client": apiClientModule,
    "lucide-react": lucideReact,
    "next/link": {
      __esModule: true,
      default: LinkStub,
    },
    "next/navigation": {
      usePathname: () => activePathname,
    },
    "@/components/assistant/route-context": {
      PLATFORM_ADMIN_ROUTE_REGISTRY: {
        home: { href: "/" },
        tenants: { href: "/tenants" },
        "tenant-governance": { href: "/tenant-governance" },
        partners: { href: "/partners" },
        users: { href: "/users" },
        fleet: { href: "/fleet" },
        "service-products": { href: "/service-products" },
        "multi-taxi-authorizations": { href: "/multi-taxi-authorizations" },
        "vehicle-eligibility": { href: "/vehicle-eligibility" },
        "fleet-partners": { href: "/fleet-partners" },
        "supply-review": { href: "/supply-review" },
        "supply-review-detail": { href: "/supply-review/[submissionId]" },
        sandbox: { href: "/sandbox" },
        "service-area-governance": { href: "/service-area-governance" },
        "sandbox-suspend": { href: "/sandbox/suspend" },
        "sandbox-compliance": { href: "/platform-admin/compliance" },
        "sandbox-investigations": { href: "/platform-admin/investigations" },
        "sandbox-evidence-exports": {
          href: "/platform-admin/evidence/exports",
        },
        "sandbox-legal-holds": { href: "/platform-admin/evidence/legal-holds" },
        "sandbox-regulatory-reports": {
          href: "/platform-admin/regulatory-reports",
        },
        "p5-disclosure": { href: "/platform-admin/p5/disclosure" },
        "p5-corrections": { href: "/platform-admin/p5/corrections" },
        "p5-records": { href: "/platform-admin/p5/records" },
        "p5-fares": { href: "/platform-admin/p5/fares" },
        switchboard: { href: "/switchboard" },
        pricing: { href: "/pricing" },
        payments: { href: "/payments" },
        reimbursements: { href: "/payments/reimbursements" },
        "adapter-registry": { href: "/adapter-registry" },
        health: { href: "/health" },
        notices: { href: "/notices" },
        audit: { href: "/audit" },
        "feature-flags": { href: "/feature-flags" },
      },
      PlatformAdminAssistantProvider: ({
        children,
      }: {
        children: React.ReactNode;
      }) => React.createElement(React.Fragment, null, children),
    },
    "@/components/assistant/platform-assistant-overlay": {
      PlatformAssistantOverlay: () => null,
    },
    "@/components/break-glass-context": {
      BreakGlassBanner: () => null,
    },
    "@/lib/platform-admin-authority": {
      usePlatformAdminAuthority: () => activeAuthority,
    },
    "@/lib/runtime-config": {
      getRuntimeApiBaseUrl: () => "https://api.drts.example",
    },
    "@/lib/i18n": {
      useTranslation: () => ({
        locale,
        setLocale: (next: Locale) => {
          locale = next;
        },
        t: tt,
      }),
    },
  });

  return load<{
    AdminShell: React.ComponentType<{
      children?: React.ReactNode;
      env?: string;
    }>;
  }>(resolve(appRoot, "components/admin-shell.tsx")).AdminShell;
}

function makeVehicle(
  overrides: Partial<VehicleRegistryRecord> = {},
): VehicleRegistryRecord {
  return {
    vehicleId: "veh-001",
    plateNo: "TAA-1001",
    createdAt: "2026-08-01T00:00:00.000Z",
    operatingArea: "taipei",
    supportedServiceBuckets: ["standard_taxi"],
    dispatchableFlag: true,
    exclusivityApproved: true,
    insuranceStatus: "valid",
    updatedAt: "2026-12-01T00:00:00.000Z",
    supplyLifecycle: {
      contract: {
        contractId: "ctr-001",
        lifecycleStatus: "active",
        startAt: "2026-01-01",
        endAt: "2027-01-01",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      insurance: {
        policyId: "pol-001",
        lifecycleStatus: "active",
        startAt: "2026-01-01",
        endAt: "2027-01-01",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      exclusivity: {
        lifecycleStatus: "active",
        declarationStatus: "submitted",
        declarationFileId: "file-001",
        reviewStatus: "approved",
        providerName: "DRTS",
        effectiveStart: "2026-01-01",
        effectiveEnd: "2027-01-01",
        reviewedAt: "2026-01-02T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
      dispatch: {
        eligible: true,
        blockedReasons: [],
        evaluatedAt: "2026-12-01T00:00:00.000Z",
      },
      offboarding: {
        status: "none",
        reason: null,
        requestedAt: null,
        effectiveAt: null,
        completedAt: null,
        requestedBy: null,
        debrandingRequired: false,
        debrandingStatus: "not_required",
        debrandingDueAt: null,
        debrandingCompletedAt: null,
        debrandingTicketId: null,
        notes: null,
      },
      lastTrace: null,
    },
    ...overrides,
  };
}

function makeDriver(
  overrides: Partial<DriverRegistryRecord> = {},
): DriverRegistryRecord {
  return {
    driverId: "drv-001",
    name: "Chen Ming",
    lifecycleStatus: "active",
    supportedServiceBuckets: ["standard_taxi"],
    licensesValid: true,
    dispatchEligible: true,
    eligibilityBlockedReasons: [],
    deviceBindings: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as DriverRegistryRecord;
}

describe("ADMIN-SUPPLY-REVIEW-FLEET-ACTIONS-NAV-20261209 regression suite", () => {
  beforeEach(() => {
    locale = "en";
    activePathname = "/";
    activeSearchParams = new URLSearchParams();
    activeAuthority = {
      actorId: "pa-reviewer-alice",
      scopes: [
        "agency:directory:read",
        "foundation:read",
        "foundation:write",
        "multi_taxi_ratings:read",
      ],
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("matches supply-review ownership strictly against the logged-in actor in shared helpers", () => {
    const actor = getPsrReviewer(tt, "pa-reviewer-alice");
    expect(actor).not.toBeNull();
    expect(actor?.name).toBe("pa-reviewer-alice");
    expect(actor?.display).toBe("pa-reviewer-alice");

    // Missing or blank actorId must not fall back to a hardcoded reviewer
    expect(getPsrReviewer(tt, undefined)).toBeNull();
    expect(getPsrReviewer(tt, null)).toBeNull();
    expect(getPsrReviewer(tt, "")).toBeNull();
    expect(getPsrReviewer(tt, "   ")).toBeNull();

    expect(
      isSupplySubmissionOwnedByReviewer(
        {
          status: "in_review",
          reviewStartedBy: "pa-reviewer-alice",
          lockedBy: "pa-reviewer-alice",
        },
        "pa-reviewer-alice",
      ),
    ).toBe(true);

    // Matches backend reviewStartedBy even if lockedBy was remapped to a display label
    expect(
      isSupplySubmissionOwnedByReviewer(
        {
          status: "in_review",
          reviewStartedBy: "platform-admin-demo-001",
          lockedBy: "林佩璇",
        },
        "platform-admin-demo-001",
      ),
    ).toBe(true);

    // Rejects other reviewers, unowned rows, missing actorId, and non-in_review rows
    expect(
      isSupplySubmissionOwnedByReviewer(
        {
          status: "in_review",
          reviewStartedBy: "LP",
          lockedBy: "林佩璇",
        },
        "pa-reviewer-alice",
      ),
    ).toBe(false);

    expect(
      isSupplySubmissionOwnedByReviewer(
        {
          status: "in_review",
          reviewStartedBy: "LP",
          lockedBy: "林佩璇",
        },
        "",
      ),
    ).toBe(false);

    expect(
      isSupplySubmissionOwnedByReviewer(
        {
          status: "in_review",
          reviewStartedBy: null,
          lockedBy: null,
        },
        "pa-reviewer-alice",
      ),
    ).toBe(false);

    expect(
      isSupplySubmissionOwnedByReviewer(
        {
          status: "submitted",
          reviewStartedBy: "pa-reviewer-alice",
          lockedBy: "pa-reviewer-alice",
        },
        "pa-reviewer-alice",
      ),
    ).toBe(false);
  });

  it("filters SupplyReviewQueuePage Mine tab by the logged-in actorId/reviewStartedBy and fails closed on missing actor data", async () => {
    const mockSubmissions = [
      {
        submissionId: "sub-mine-exact",
        submissionType: "vehicle_onboarding",
        fleetPartnerId: "fp-metro",
        fleetPartnerName: "Metropolitan Fleet",
        subject: "Alice Vehicle TAA-001",
        revisionNo: 1,
        status: "in_review",
        submittedAt: "2026-12-12T01:00:00.000Z",
        missingItemsCount: 0,
        reviewStartedBy: "pa-reviewer-alice",
        lockedBy: "pa-reviewer-alice",
        businessArea: "taipei",
        supportedServiceProductCodes: ["realtime"],
      },
      {
        submissionId: "sub-mine-remapped",
        submissionType: "driver_onboarding",
        fleetPartnerId: "fp-metro",
        fleetPartnerName: "Metropolitan Fleet",
        subject: "Alice Remapped TAA-002",
        revisionNo: 2,
        status: "in_review",
        submittedAt: "2026-12-12T01:05:00.000Z",
        missingItemsCount: 0,
        reviewStartedBy: "pa-reviewer-alice",
        lockedBy: "林佩璇",
        businessArea: "taipei",
        supportedServiceProductCodes: ["airport"],
      },
      {
        submissionId: "sub-other-lp",
        submissionType: "vehicle_onboarding",
        fleetPartnerId: "fp-lanyang",
        fleetPartnerName: "Lanyang Fleet",
        subject: "Hardcoded LP Row",
        revisionNo: 1,
        status: "in_review",
        submittedAt: "2026-12-12T01:10:00.000Z",
        missingItemsCount: 0,
        reviewStartedBy: "LP",
        lockedBy: "林佩璇",
        businessArea: "yilan",
        supportedServiceProductCodes: ["realtime"],
      },
      {
        submissionId: "sub-other-bob",
        submissionType: "vehicle_onboarding",
        fleetPartnerId: "fp-coastal",
        fleetPartnerName: "Coastal Fleet",
        subject: "Bob Vehicle TBB-003",
        revisionNo: 1,
        status: "in_review",
        submittedAt: "2026-12-12T01:15:00.000Z",
        missingItemsCount: 0,
        reviewStartedBy: "pa-reviewer-bob",
        lockedBy: "pa-reviewer-bob",
        businessArea: "taichung",
        supportedServiceProductCodes: ["business"],
      },
      {
        submissionId: "sub-unowned",
        submissionType: "vehicle_onboarding",
        fleetPartnerId: "fp-metro",
        fleetPartnerName: "Metropolitan Fleet",
        subject: "Unowned In-Review Row",
        revisionNo: 1,
        status: "in_review",
        submittedAt: "2026-12-12T01:20:00.000Z",
        missingItemsCount: 0,
        reviewStartedBy: null,
        lockedBy: null,
        businessArea: "taipei",
        supportedServiceProductCodes: ["realtime"],
      },
      {
        submissionId: "sub-pending",
        submissionType: "vehicle_onboarding",
        fleetPartnerId: "fp-metro",
        fleetPartnerName: "Metropolitan Fleet",
        subject: "Pending Submission",
        revisionNo: 1,
        status: "submitted",
        submittedAt: "2026-12-12T01:25:00.000Z",
        missingItemsCount: 0,
        reviewStartedBy: null,
        lockedBy: null,
        businessArea: "taipei",
        supportedServiceProductCodes: ["realtime"],
      },
      {
        submissionId: "sub-history-alice",
        submissionType: "driver_onboarding",
        fleetPartnerId: "fp-metro",
        fleetPartnerName: "Metropolitan Fleet",
        subject: "Alice Approved History",
        revisionNo: 1,
        status: "approved",
        submittedAt: "2026-12-12T00:30:00.000Z",
        missingItemsCount: 0,
        reviewStartedBy: "pa-reviewer-alice",
        lockedBy: null,
        businessArea: "taipei",
        supportedServiceProductCodes: ["realtime"],
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/admin/supply-review/submissions")) {
          return jsonResponse(mockSubmissions);
        }
        return jsonResponse({});
      }),
    );

    activeClient = new ApiClient({ baseUrl: "http://localhost" });
    const SupplyReviewQueuePage = loadSupplyReviewQueuePage();

    // 1. Positive logged-in actor: only rows owned by pa-reviewer-alice appear under Mine
    activeAuthority = {
      actorId: "pa-reviewer-alice",
      scopes: ["foundation:read"],
    };

    const { unmount } = render(React.createElement(SupplyReviewQueuePage));

    await waitFor(() => {
      expect(screen.getByText("Pending Submission")).toBeTruthy();
    });

    const mineTabText = tt("supplyReview.queue.tabMine");
    const mineTab = screen.getByText(mineTabText);
    expect(mineTab.textContent).toContain("2");

    fireEvent.click(mineTab);

    await waitFor(() => {
      expect(screen.getByText("Alice Vehicle TAA-001")).toBeTruthy();
      expect(screen.getByText("Alice Remapped TAA-002")).toBeTruthy();
    });
    expect(screen.queryByText("Hardcoded LP Row")).toBeNull();
    expect(screen.queryByText("Bob Vehicle TBB-003")).toBeNull();
    expect(screen.queryByText("Unowned In-Review Row")).toBeNull();
    expect(screen.queryByText("Pending Submission")).toBeNull();
    expect(screen.queryByText("Alice Approved History")).toBeNull();

    // History tab renders approved item without a bogus lock icon
    fireEvent.click(screen.getByText(tt("supplyReview.queue.tabHistory")));
    await waitFor(() => {
      expect(screen.getByText("Alice Approved History")).toBeTruthy();
    });
    expect(screen.queryByText(/🔒/)).toBeNull();

    unmount();

    // 2. Missing actorId (empty string): fail closed, count 0, never matches LP or unowned rows
    activeAuthority = {
      actorId: "",
      scopes: ["foundation:read"],
    };

    const { unmount: unmountEmptyActor } = render(
      React.createElement(SupplyReviewQueuePage),
    );

    await waitFor(() => {
      expect(screen.getByText("Pending Submission")).toBeTruthy();
    });

    const emptyActorMineTab = screen.getByText(mineTabText);
    expect(emptyActorMineTab.textContent).toContain("0");

    fireEvent.click(emptyActorMineTab);

    await waitFor(() => {
      expect(screen.queryByText("Pending Submission")).toBeNull();
    });
    expect(screen.queryByText("Hardcoded LP Row")).toBeNull();
    expect(screen.queryByText("Alice Vehicle TAA-001")).toBeNull();
    expect(screen.queryByText("Unowned In-Review Row")).toBeNull();
    expect(screen.queryByText("Bob Vehicle TBB-003")).toBeNull();

    unmountEmptyActor();

    // 3. Whitespace-only actorId: also fails closed
    activeAuthority = {
      actorId: "   ",
      scopes: ["foundation:read"],
    };

    render(React.createElement(SupplyReviewQueuePage));

    await waitFor(() => {
      expect(screen.getByText("Pending Submission")).toBeTruthy();
    });

    const blankActorMineTab = screen.getByText(mineTabText);
    expect(blankActorMineTab.textContent).toContain("0");
    fireEvent.click(blankActorMineTab);
    await waitFor(() => {
      expect(screen.queryByText("Pending Submission")).toBeNull();
    });
    expect(screen.queryByText("Hardcoded LP Row")).toBeNull();
    expect(screen.queryByText("Unowned In-Review Row")).toBeNull();
  }, 20_000);

  it("enables fleet filtering, filtered_empty recovery, blocked-driver CSV export, and wired offboarding APIs while keeping missing advance endpoint honestly disabled", async () => {
    const vehicles: VehicleRegistryRecord[] = [
      makeVehicle({
        vehicleId: "veh-taipei-001",
        plateNo: "TAA-1001",
        operatingArea: "taipei",
        dispatchableFlag: true,
      }),
      makeVehicle({
        vehicleId: "veh-taichung-002",
        plateNo: "TBB-2002",
        operatingArea: "taichung",
        dispatchableFlag: false,
        supplyLifecycle: {
          ...makeVehicle().supplyLifecycle,
          dispatch: {
            eligible: false,
            blockedReasons: ["manual_hold"],
            evaluatedAt: "2026-12-01T00:00:00.000Z",
          },
        },
      }),
      makeVehicle({
        vehicleId: "veh-offboard-003",
        plateNo: "TCC-3003",
        operatingArea: "yilan",
        dispatchableFlag: false,
        supplyLifecycle: {
          ...makeVehicle().supplyLifecycle,
          offboarding: {
            status: "debranding_required",
            reason: "fleet_exit",
            requestedAt: "2026-12-10T00:00:00.000Z",
            effectiveAt: null,
            completedAt: null,
            requestedBy: "pa-admin-001",
            debrandingRequired: true,
            debrandingStatus: "pending",
            debrandingDueAt: "2026-12-17",
            debrandingCompletedAt: null,
            debrandingTicketId: "TKT-3003",
            notes: null,
          },
        },
      }),
    ];
    const drivers: DriverRegistryRecord[] = [
      makeDriver({
        driverId: "drv-ok-1",
        name: "Eligible Driver",
        dispatchEligible: true,
        eligibilityBlockedReasons: [],
      }),
      makeDriver({
        driverId: "drv-blk-2",
        name: "=Blocked, Driver",
        dispatchEligible: false,
        licensesValid: false,
        eligibilityBlockedReasons: ["licenses_invalid"],
      }),
    ];
    const contracts: VehicleContractRecord[] = [];
    const exclusivities: DispatchExclusivityRecord[] = [];

    const offboardingRequests: Array<{
      url: string;
      body: Record<string, unknown>;
    }> = [];
    const debrandingRequests: Array<{
      url: string;
      body: Record<string, unknown>;
    }> = [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/regulatory-registry/vehicles")) {
          return jsonResponse({ items: vehicles });
        }
        if (url.endsWith("/api/regulatory-registry/drivers")) {
          return jsonResponse({ items: drivers });
        }
        if (url.endsWith("/api/regulatory-registry/contracts")) {
          return jsonResponse({ items: contracts });
        }
        if (url.endsWith("/api/regulatory-registry/exclusivities")) {
          return jsonResponse({ items: exclusivities });
        }
        if (
          url.endsWith(
            "/api/regulatory-registry/vehicles/veh-taipei-001/offboarding",
          ) &&
          init?.method === "POST"
        ) {
          const body = JSON.parse(String(init.body ?? "{}")) as Record<
            string,
            unknown
          >;
          offboardingRequests.push({ url, body });
          return jsonResponse(vehicles[0]);
        }
        if (
          url.endsWith(
            "/api/regulatory-registry/vehicles/veh-offboard-003/offboarding/complete-debranding",
          ) &&
          init?.method === "POST"
        ) {
          const body = JSON.parse(String(init.body ?? "{}")) as Record<
            string,
            unknown
          >;
          debrandingRequests.push({ url, body });
          return jsonResponse(vehicles[2]);
        }
        return jsonResponse({});
      },
    );

    vi.stubGlobal("fetch", fetchMock);
    activeClient = new ApiClient({
      baseUrl: "http://localhost",
    });

    const FleetPage = loadFleetPage();
    render(React.createElement(FleetPage));

    await waitFor(() => {
      expect(screen.getByText("TAA-1001")).toBeTruthy();
      expect(screen.getByText("TBB-2002")).toBeTruthy();
    });

    // 1. Filter button must be enabled, filter rows by text & status, and show filtered_empty
    const filterBtn = screen.getByRole("button", { name: /^Filter$/i });
    expect((filterBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(filterBtn);

    const searchInput = await screen.findByRole("textbox");
    fireEvent.change(searchInput, { target: { value: "TBB-2002" } });

    await waitFor(() => {
      expect(screen.getByText("TBB-2002")).toBeTruthy();
      expect(screen.queryByText("TAA-1001")).toBeNull();
    });

    // Narrow to zero results -> filtered_empty + clear restores rows
    fireEvent.change(searchInput, { target: { value: "NO-SUCH-PLATE" } });
    await waitFor(() => {
      expect(screen.getByText("filtered_empty")).toBeTruthy();
    });

    const clearButtons = screen.getAllByRole("button", {
      name: /Clear filters/i,
    });
    fireEvent.click(clearButtons[0]!);
    await waitFor(() => {
      expect(screen.getByText("TAA-1001")).toBeTruthy();
      expect(screen.getByText("TBB-2002")).toBeTruthy();
    });

    // 2. Blocked drivers CSV export must be enabled and trigger a formula-safe UTF-8 CSV download
    fireEvent.click(screen.getByRole("button", { name: /Drivers/i }));
    const exportBtn = await screen.findByRole("button", {
      name: /Export list/i,
    });
    expect((exportBtn as HTMLButtonElement).disabled).toBe(false);

    let exportedBlob: Blob | null = null;
    const createObjectUrlSpy = vi.fn((blob: Blob) => {
      exportedBlob = blob;
      return "blob:fleet-blocked-drivers";
    });
    const revokeObjectUrlSpy = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectUrlSpy,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectUrlSpy,
      configurable: true,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    fireEvent.click(exportBtn);

    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith(
      "blob:fleet-blocked-drivers",
    );
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(exportedBlob).not.toBeNull();

    const csvText = buildBlockedDriversCsv(
      drivers.filter((d) => !d.dispatchEligible),
    );
    expect(csvText.startsWith("\uFEFFdriverId,name")).toBe(true);
    expect(csvText).toContain("drv-blk-2");
    expect(csvText).toContain('"\'=Blocked, Driver"');
    expect(csvText).not.toContain("drv-ok-1");

    // 3. Offboarding tab: Initiate + Complete debranding call real APIs; Advance stays honestly disabled
    fireEvent.click(screen.getByRole("button", { name: /Offboarding/i }));
    const initiateButtons = await screen.findAllByRole("button", {
      name: /^Initiate$/i,
    });
    const headerInitiateBtn = initiateButtons[0] as HTMLButtonElement;
    expect(headerInitiateBtn.disabled).toBe(false);

    const advanceButtons = screen.getAllByRole("button", {
      name: /^Advance$/i,
    });
    for (const btn of advanceButtons) {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    }

    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.spyOn(window, "prompt")
      .mockReturnValueOnce("contract_ended")
      .mockReturnValueOnce("veh-taipei-001");

    fireEvent.click(headerInitiateBtn);

    await waitFor(() => {
      expect(offboardingRequests.length).toBe(1);
    });
    expect(offboardingRequests[0]?.body.requestedBy).toBe("pa-reviewer-alice");
    expect(offboardingRequests[0]?.body.reason).toBe("contract_ended");

    vi.spyOn(window, "prompt").mockReturnValueOnce("debranded-verified");
    const completeDebrandingBtn = screen.getByRole("button", {
      name: /Complete debranding/i,
    });
    expect((completeDebrandingBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(completeDebrandingBtn);

    await waitFor(() => {
      expect(debrandingRequests.length).toBe(1);
    });
    expect(debrandingRequests[0]?.body.debrandingTicketId).toBe("TKT-3003");
    expect(debrandingRequests[0]?.body.notes).toBe("debranded-verified");
  }, 20_000);

  it("renders navigation links for all four previously orphan pages, gates them by existing scopes, and resolves detail breadcrumbs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ status: "healthy" })),
    );

    const AdminShell = loadAdminShell();

    // Full platform-admin scopes: all four routes appear
    const { unmount } = render(
      React.createElement(
        AdminShell,
        { env: "dev" },
        React.createElement("div", null, "body"),
      ),
    );

    const links = screen
      .getAllByRole("link")
      .map((el) => el.getAttribute("href"));
    expect(links).toContain("/agencies");
    expect(links).toContain("/multi-taxi-certificates");
    expect(links).toContain("/p5-ratings");
    expect(links).toContain("/p5-fare-anomalies");

    unmount();

    // Restricted scopes: only foundation:read -> certificates & fare anomalies visible; agencies & ratings hidden
    activeAuthority = {
      actorId: "pa-limited-001",
      scopes: ["foundation:read"],
    };

    const { unmount: unmountRestricted } = render(
      React.createElement(
        AdminShell,
        { env: "dev" },
        React.createElement("div", null, "body"),
      ),
    );

    const restrictedLinks = screen
      .getAllByRole("link")
      .map((el) => el.getAttribute("href"));
    expect(restrictedLinks).toContain("/multi-taxi-certificates");
    expect(restrictedLinks).toContain("/p5-fare-anomalies");
    expect(restrictedLinks).not.toContain("/agencies");
    expect(restrictedLinks).not.toContain("/p5-ratings");

    unmountRestricted();

    // Empty scopes: fail-closed hides all four scope-gated routes
    activeAuthority = {
      actorId: "pa-no-scopes",
      scopes: [],
    };
    const { unmount: unmountEmpty } = render(
      React.createElement(
        AdminShell,
        { env: "dev" },
        React.createElement("div", null, "body"),
      ),
    );
    const emptyScopeLinks = screen
      .getAllByRole("link")
      .map((el) => el.getAttribute("href"));
    expect(emptyScopeLinks).not.toContain("/agencies");
    expect(emptyScopeLinks).not.toContain("/multi-taxi-certificates");
    expect(emptyScopeLinks).not.toContain("/p5-ratings");
    expect(emptyScopeLinks).not.toContain("/p5-fare-anomalies");
    unmountEmpty();

    // Detail subpath highlights active link and renders detail breadcrumb
    activeAuthority = {
      actorId: "pa-admin-001",
      scopes: ["agency:directory:read", "foundation:read", "multi_taxi_ratings:read"],
    };
    activePathname = "/p5-fare-anomalies/qs-001";
    render(
      React.createElement(
        AdminShell,
        { env: "dev" },
        React.createElement("div", null, "detail"),
      ),
    );

    const activeLink = screen
      .getAllByRole("link")
      .find((el) => el.getAttribute("href") === "/p5-fare-anomalies");
    expect(activeLink?.getAttribute("aria-current")).toBe("page");
    expect(
      screen.getByText(tt("adminShell.breadcrumb.detail")),
    ).toBeTruthy();
  }, 20_000);
});
