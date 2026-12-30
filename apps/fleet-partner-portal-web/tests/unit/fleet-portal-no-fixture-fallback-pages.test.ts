import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { Children, isValidElement, type ReactNode } from "react";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCanvasTheme } from "../../../../packages/ui-web/src/canvas-tokens";
import { normalizeServerRuntimeEnv } from "../../../../packages/ui-web/src/environment-badge/environment-resolver";
import { t } from "../../lib/translations";

// Follow the existing fleet-password-public-entry server-component harness:
// compile the real TSX with React's automatic runtime (the app's Vite config
// preserves JSX). Mock only framework/API boundaries and leaf UI components.
const appRoot = resolve(import.meta.dirname, "../..");
const requireExternal = createRequire(resolve(appRoot, "package.json"));
const CanvasBanner = () => null;
const CanvasEmptyState = () => null;
const FleetPortalShell = () => null;
const DataSourceNotice = () => null;
const SupplySubmissionDetailView = () => null;
const client = {
  get: vi.fn(),
  getList: vi.fn(),
  listFleetPortalDrivers: vi.fn(),
  listFleetPortalSupplySubmissions: vi.fn(),
  getFleetPortalSupplySubmission: vi.fn(),
  listFleetPortalReadiness: vi.fn(),
  listFleetPortalStatements: vi.fn(),
  getFleetPortalQualityMetrics: vi.fn(),
};

let mockRequestHeaders = new Headers({
  "x-drts-fleet-pathname": "/dashboard",
});

function createLoader() {
  const cache = new Map<string, unknown>();
  const mocks: Record<string, unknown> = {
    "server-only": {},
    "next/headers": {
      headers: async () => mockRequestHeaders,
      cookies: async () => ({ get: () => undefined }),
    },
    "next/navigation": {
      notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
      },
      redirect: (url: string) => {
        const err = new Error(`NEXT_REDIRECT:${url}`) as Error & {
          digest?: string;
        };
        err.digest = `NEXT_REDIRECT;replace;${url};307;`;
        throw err;
      },
    },
    "@drts/control-plane-auth": {
      CONTROL_PLANE_IAP_EMAIL_HEADER: "x-goog-authenticated-user-email",
    },
    "@drts/ui-web": {
      normalizeServerRuntimeEnv,
      buildCanvasTheme,
      CanvasBanner,
      CanvasEmptyState,
    },
    "@/components/fleet-portal-shell": { FleetPortalShell },
    "@/components/fleet-supply-workspace": { SupplySubmissionDetailView },
    "@/components/portal-tables": { CasesTable: () => null },
    "@/components/fleet-statement-actions": {
      StatementDecisionNote: () => null,
    },
    "@/lib/i18n": { LanguageProvider: () => null },
    "@/lib/runtime-config": { RuntimeConfigScript: () => null },
    "@/lib/fleet-portal-ui": { DataSourceNotice },
    "./case-reply-composer": { CaseReplyComposer: () => null },
    "../case-response-action": { CaseResponseAction: () => null },
    "../case-export-action": { CaseExportAction: () => null },
    "./api-client.server": {
      getServerFleetPartnerClient: async () => ({
        client,
        fleetPartnerId: "fleet-unit-test",
      }),
    },
    "./fleet-session-gate.server": {
      fleetPortalAuthRequired: () =>
        process.env.DRTS_FLEET_PORTAL_AUTH_REQUIRED === "true",
      redirectToLoginIfSessionRejected: (
        error: unknown,
        requestHeaders: Headers,
      ) => {
        if (process.env.DRTS_FLEET_PORTAL_AUTH_REQUIRED !== "true") return;
        const statusCode = (error as { statusCode?: unknown })?.statusCode;
        if (statusCode !== 401) return;
        const pathname =
          requestHeaders.get("x-drts-fleet-pathname") || "/";
        const err = new Error(`NEXT_REDIRECT:/login`) as Error & {
          digest?: string;
        };
        err.digest = `NEXT_REDIRECT;replace;/login?redirect_uri=${encodeURIComponent(pathname)}&session=expired;307;`;
        throw err;
      },
    },
  };
  function load<T>(target: string): T {
    const file = [target, `${target}.ts`, `${target}.tsx`].find((path) =>
      existsSync(path),
    );
    if (!file) throw new Error(`Missing test module: ${target}`);
    if (cache.has(file)) return cache.get(file) as T;
    // Optional historical source read for the exact same regression against a
    // git ref, without resetting the active tree or copying the repository.
    const ref = process.env.FLEET_REGRESSION_SOURCE_REF;
    const source = ref
      ? execFileSync(
          "git",
          [
            "show",
            `${ref}:apps/fleet-partner-portal-web/${file.slice(appRoot.length + 1)}`,
          ],
          { cwd: appRoot, encoding: "utf8" },
        )
      : readFileSync(file, "utf8");
    const output = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const mod = { exports: {} };
    cache.set(file, mod.exports);
    const localRequire = (id: string): unknown => {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id.endsWith(".css")) return {};
      if (id.startsWith("@/")) return load(resolve(appRoot, id.slice(2)));
      if (id.startsWith(".")) return load(resolve(dirname(file), id));
      return requireExternal(id);
    };
    new Function("require", "module", "exports", output)(
      localRequire,
      mod,
      mod.exports,
    );
    cache.set(file, mod.exports);
    return mod.exports as T;
  }
  return load;
}
const load = createLoader();
const RootLayout = load<typeof import("../../app/layout")>(
  resolve(appRoot, "app/layout.tsx"),
).default;
const FleetQualityPage = load<typeof import("../../app/quality/page")>(
  resolve(appRoot, "app/quality/page.tsx"),
).default;
const FleetCasesPage = load<typeof import("../../app/cases/page")>(
  resolve(appRoot, "app/cases/page.tsx"),
).default;
const FleetCaseDetailPage = load<
  typeof import("../../app/cases/[caseId]/page")
>(resolve(appRoot, "app/cases/[caseId]/page.tsx")).default;
const StatementDetailPage = load<
  typeof import("../../app/statements/[id]/page")
>(resolve(appRoot, "app/statements/[id]/page.tsx")).default;
const FleetSupplySubmissionDetailPage = load<
  typeof import("../../app/supply/submissions/[submissionId]/page")
>(resolve(appRoot, "app/supply/submissions/[submissionId]/page.tsx")).default;

function elements(
  node: ReactNode,
): React.ReactElement<Record<string, unknown>>[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<Record<string, unknown>>(child)) return [];
    return [child, ...elements(child.props.children as ReactNode)];
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("DRTS_HOST_PARTNER_ID", "");
  mockRequestHeaders = new Headers({ "x-drts-fleet-pathname": "/dashboard" });
  client.listFleetPortalDrivers.mockResolvedValue([]);
  client.listFleetPortalSupplySubmissions.mockResolvedValue([]);
  client.getList.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());

describe("RootLayout document demo navigation", () => {
  it.each([
    [undefined, "true", false],
    ["", "true", false],
    ["unknown", "true", false],
    ["invalid-tier", "true", false],
    ["production", "true", false],
    [" PROD ", "true", false],
    ["development", undefined, false],
    ["staging", undefined, false],
    ["preview", "false", false],
    ["test", "TRUE", false],
    ["development", "true", true],
    ["staging", "true", true],
    ["preview", "true", true],
    ["test", "true", true],
  ])(
    "DRTS_ENV=%s, FLEET_DOCUMENT_DEMO_ENABLED=%s => visible=%s",
    async (env, flag, visible) => {
      vi.stubEnv("DRTS_ENV", env);
      vi.stubEnv("FLEET_DOCUMENT_DEMO_ENABLED", flag);
      const tree = await RootLayout({ children: null });
      const shell = elements(tree).find(
        (element) => element.type === FleetPortalShell,
      );
      expect(shell).toBeDefined();
      const nav = shell!.props.fleetNav as { href?: string; key?: string }[];
      expect(nav.some((item) => item.href === "/demo")).toBe(visible);
      expect(nav.some((item) => item.key === "documents")).toBe(true);
    },
  );
});

describe("Empty-message API errors reach the real page error branches", () => {
  beforeEach(() => {
    for (const method of Object.values(client))
      method.mockRejectedValue(new Error(""));
  });

  it.each([
    ["quality", () => FleetQualityPage()],
    ["cases", () => FleetCasesPage({})],
    [
      "statement detail",
      () =>
        StatementDetailPage({ params: Promise.resolve({ id: "fst_2026_04" }) }),
    ],
  ] as const)(
    "%s shows READ_FAILED, without a fixture notice or false 404",
    async (_name, page) => {
      const tree = elements(await page());
      expect(
        tree.some(
          (element) =>
            element.type === CanvasBanner &&
            element.props.tone === "danger" &&
            element.props.body === "READ_FAILED",
        ),
      ).toBe(true);
      expect(tree.some((element) => element.type === DataSourceNotice)).toBe(
        false,
      );
    },
  );

  it("case detail shows the unavailable state instead of a false 404", async () => {
    const tree = elements(
      await FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "case-real-missing-999" }),
      }),
    );
    expect(
      tree.some(
        (element) =>
          element.type === CanvasEmptyState &&
          element.props.title === t("cases.detailUnavailable", "zh"),
      ),
    ).toBe(true);
    expect(tree.some((element) => element.type === DataSourceNotice)).toBe(
      false,
    );
  });

  it("preserves the statement 404 for a successful empty scoped read", async () => {
    client.listFleetPortalStatements.mockResolvedValue([]);
    await expect(
      StatementDetailPage({
        params: Promise.resolve({ id: "other-fleet-or-missing" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("preserves the case 404 for a successful missing-case read", async () => {
    client.get.mockResolvedValue({ caseDetail: null, attachments: [] });
    client.getList.mockResolvedValue([]);
    await expect(
      FleetCaseDetailPage({
        params: Promise.resolve({ caseId: "missing-case" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

const DRIVER_PAGE_SUBMISSION_ID = "11111111-1111-4111-8111-111111111111";
const VEHICLE_PAGE_SUBMISSION_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_FLEET_PAGE_SUBMISSION_ID = "33333333-3333-4333-8333-333333333333";
const MISSING_PAGE_SUBMISSION_ID = "44444444-4444-4444-8444-444444444444";
const TRUNCATED_PAGE_SUBMISSION_ID = "11111111-1111-4111-8111";

describe("FleetSupplySubmissionDetailPage single-item loading and access control", () => {
  it.each([
    [
      "driver renewal (profile_correction)",
      {
        submission: {
          submissionId: DRIVER_PAGE_SUBMISSION_ID,
          fleetPartnerId: "fleet-unit-test",
          submissionType: "profile_correction",
          status: "draft",
        },
        driverDraft: { name: "陳志明" },
        vehicleDraft: null,
        documents: [{ documentId: "doc-drv-1" }],
        reviewEvents: [{ eventId: "evt-drv-1" }],
      },
    ],
    [
      "vehicle renewal (contract_update)",
      {
        submission: {
          submissionId: VEHICLE_PAGE_SUBMISSION_ID,
          fleetPartnerId: "fleet-unit-test",
          submissionType: "contract_update",
          status: "draft",
        },
        driverDraft: null,
        vehicleDraft: { plateNo: "TDA-8899" },
        documents: [{ documentId: "doc-veh-1" }],
        reviewEvents: [{ eventId: "evt-veh-1" }],
      },
    ],
  ])(
    "renders %s from getFleetPortalSupplySubmission with zero list/readiness calls",
    async (_label, detail) => {
      client.getFleetPortalSupplySubmission.mockResolvedValue(detail);

      const tree = elements(
        await FleetSupplySubmissionDetailPage({
          params: Promise.resolve({
            submissionId: detail.submission.submissionId,
          }),
        }),
      );
      const view = tree.find(
        (element) => element.type === SupplySubmissionDetailView,
      );
      expect(view).toBeDefined();
      expect(view?.props.source).toBe("live");
      expect(view?.props.initialDetail).toEqual(detail);
      expect(client.getFleetPortalSupplySubmission).toHaveBeenCalledTimes(1);
      expect(client.getFleetPortalSupplySubmission).toHaveBeenCalledWith(
        detail.submission.submissionId,
      );
      expect(client.listFleetPortalSupplySubmissions).not.toHaveBeenCalled();
      expect(client.listFleetPortalReadiness).not.toHaveBeenCalled();
    },
  );

  it.each(["sub_s38", TRUNCATED_PAGE_SUBMISSION_ID])(
    "throws NEXT_NOT_FOUND for non-UUID submission id %s without calling the single-item API",
    async (badId) => {
      // Mirror the live PostgreSQL uuid cast failure if the endpoint were called.
      client.getFleetPortalSupplySubmission.mockRejectedValue(
        Object.assign(new Error("invalid input syntax for type uuid"), {
          statusCode: 500,
          code: "INTERNAL_SERVER_ERROR",
        }),
      );

      await expect(
        FleetSupplySubmissionDetailPage({
          params: Promise.resolve({ submissionId: badId }),
        }),
      ).rejects.toThrow("NEXT_NOT_FOUND");
      expect(client.getFleetPortalSupplySubmission).not.toHaveBeenCalled();
      expect(client.listFleetPortalSupplySubmissions).not.toHaveBeenCalled();
      expect(client.listFleetPortalReadiness).not.toHaveBeenCalled();
    },
  );

  it("throws NEXT_NOT_FOUND on missing submission 404 for a valid UUID", async () => {
    client.getFleetPortalSupplySubmission.mockRejectedValue(
      Object.assign(new Error("missing"), {
        statusCode: 404,
        code: "NOT_FOUND",
      }),
    );

    await expect(
      FleetSupplySubmissionDetailPage({
        params: Promise.resolve({ submissionId: MISSING_PAGE_SUBMISSION_ID }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    expect(client.getFleetPortalSupplySubmission).toHaveBeenCalledWith(
      MISSING_PAGE_SUBMISSION_ID,
    );
    expect(client.listFleetPortalSupplySubmissions).not.toHaveBeenCalled();
    expect(client.listFleetPortalReadiness).not.toHaveBeenCalled();
  });

  it("throws NEXT_NOT_FOUND on cross-fleet 403 FLEET_SCOPE_DENIED", async () => {
    client.getFleetPortalSupplySubmission.mockRejectedValue(
      Object.assign(new Error("denied"), {
        statusCode: 403,
        code: "FLEET_SCOPE_DENIED",
      }),
    );

    await expect(
      FleetSupplySubmissionDetailPage({
        params: Promise.resolve({
          submissionId: OTHER_FLEET_PAGE_SUBMISSION_ID,
        }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    expect(client.getFleetPortalSupplySubmission).toHaveBeenCalledWith(
      OTHER_FLEET_PAGE_SUBMISSION_ID,
    );
    expect(client.listFleetPortalSupplySubmissions).not.toHaveBeenCalled();
    expect(client.listFleetPortalReadiness).not.toHaveBeenCalled();
  });

  it("propagates live API 503 failure instead of fixture fallback or false 404", async () => {
    const error = Object.assign(new Error("SUPPLY_API_503"), {
      statusCode: 503,
      code: "INTERNAL_ERROR",
    });
    client.getFleetPortalSupplySubmission.mockRejectedValue(error);

    await expect(
      FleetSupplySubmissionDetailPage({
        params: Promise.resolve({ submissionId: DRIVER_PAGE_SUBMISSION_ID }),
      }),
    ).rejects.toBe(error);
    expect(client.getFleetPortalSupplySubmission).toHaveBeenCalledWith(
      DRIVER_PAGE_SUBMISSION_ID,
    );
    expect(client.listFleetPortalSupplySubmissions).not.toHaveBeenCalled();
    expect(client.listFleetPortalReadiness).not.toHaveBeenCalled();
  });
});

describe("RootLayout supply submission detail badge skip and route boundaries", () => {
  it.each([
    `/supply/submissions/${DRIVER_PAGE_SUBMISSION_ID}`,
    "/supply/submissions/17a70d0b-0129-45a7-8080-05f7a74684cd",
  ])(
    "skips loadNavBadges on detail route %s while preserving full portal navigation",
    async (pathname) => {
      mockRequestHeaders = new Headers({ "x-drts-fleet-pathname": pathname });
      const tree = await RootLayout({ children: null });
      const shell = elements(tree).find(
        (element) => element.type === FleetPortalShell,
      );

      expect(shell).toBeDefined();
      expect(shell!.props.hostOnly).toBe(false);
      expect(client.listFleetPortalSupplySubmissions).not.toHaveBeenCalled();
      expect(client.listFleetPortalDrivers).not.toHaveBeenCalled();
      expect(client.getList).not.toHaveBeenCalled();
      expect(client.listFleetPortalReadiness).not.toHaveBeenCalled();

      const nav = shell!.props.fleetNav as { key?: string; badge?: string }[];
      for (const expectedKey of [
        "dashboard",
        "supply",
        "supply-submissions",
        "drivers",
        "vehicles",
        "trips",
        "revenue",
        "statements",
        "documents",
        "training",
        "cases",
        "quality",
      ]) {
        expect(nav.some((item) => item.key === expectedKey)).toBe(true);
      }
      expect(nav.find((item) => item.key === "drivers")?.badge).toBeUndefined();
      expect(
        nav.find((item) => item.key === "documents")?.badge,
      ).toBeUndefined();
      expect(nav.find((item) => item.key === "cases")?.badge).toBeUndefined();
    },
  );

  it.each([
    ["development", "true", true],
    ["production", "true", false],
  ])(
    "preserves demo nav gating on detail route when DRTS_ENV=%s FLEET_DOCUMENT_DEMO_ENABLED=%s",
    async (env, flag, visible) => {
      mockRequestHeaders = new Headers({
        "x-drts-fleet-pathname": `/supply/submissions/${DRIVER_PAGE_SUBMISSION_ID}`,
      });
      vi.stubEnv("DRTS_ENV", env);
      vi.stubEnv("FLEET_DOCUMENT_DEMO_ENABLED", flag);

      const tree = await RootLayout({ children: null });
      const shell = elements(tree).find(
        (element) => element.type === FleetPortalShell,
      );
      expect(shell).toBeDefined();
      const nav = shell!.props.fleetNav as { href?: string }[];
      expect(nav.some((item) => item.href === "/demo")).toBe(visible);
      expect(client.listFleetPortalSupplySubmissions).not.toHaveBeenCalled();
      expect(client.listFleetPortalDrivers).not.toHaveBeenCalled();
      expect(client.getList).not.toHaveBeenCalled();
    },
  );

  it.each([
    "/supply/submissions",
    "/supply/submissions/",
    "/supply/submissions/sub-1/extra",
    "/supply/submissions/sub-1/",
    "/supply/submissions/.",
    "/supply/submissions/..",
    "/supply/submissions/ ",
    "/supply/submissions-extra/sub-1",
    "/supply",
    "/supply/renewals/new",
    "/dashboard",
    null,
  ])(
    "still loads live nav badges on non-detail route %s",
    async (pathname) => {
      mockRequestHeaders =
        pathname === null
          ? new Headers()
          : new Headers({ "x-drts-fleet-pathname": pathname });
      client.listFleetPortalDrivers.mockResolvedValue([
        {
          driverId: "drv-1",
          fleetPartnerId: "fleet-unit-test",
          name: "Driver One",
          currentVehiclePlateNo: "ABC-1001",
          workState: "available",
          licensesValid: true,
          supportedServiceBuckets: ["standard_taxi"],
          dispatchEligible: true,
        },
      ]);
      client.listFleetPortalSupplySubmissions.mockResolvedValue([
        {
          submission: { submissionId: "sub-1" },
          documents: [
            {
              documentId: "doc-1",
              submissionId: "sub-1",
              documentType: "insurance_policy",
              reviewStatus: "pending",
            },
          ],
        },
      ]);
      client.getList.mockResolvedValue([{ caseId: "case-1" }]);

      const tree = await RootLayout({ children: null });
      const shell = elements(tree).find(
        (element) => element.type === FleetPortalShell,
      );
      expect(shell).toBeDefined();
      expect(client.listFleetPortalSupplySubmissions).toHaveBeenCalledTimes(1);
      expect(client.listFleetPortalDrivers).toHaveBeenCalledTimes(1);
      expect(client.getList).toHaveBeenCalledTimes(1);

      const nav = shell!.props.fleetNav as { key?: string; badge?: string }[];
      expect(nav.find((item) => item.key === "drivers")?.badge).toBe("1");
      expect(nav.find((item) => item.key === "documents")?.badge).toBe("1");
      expect(nav.find((item) => item.key === "cases")?.badge).toBe("1");
    },
  );

  it.each(["/login", "/invite", "/forgot-password", "/reset-password"])(
    "preserves standalone public entry page %s with no shell or badge reads",
    async (pathname) => {
      mockRequestHeaders = new Headers({ "x-drts-fleet-pathname": pathname });
      const tree = await RootLayout({ children: null });
      expect(
        elements(tree).some((element) => element.type === FleetPortalShell),
      ).toBe(false);
      expect(client.listFleetPortalSupplySubmissions).not.toHaveBeenCalled();
      expect(client.listFleetPortalDrivers).not.toHaveBeenCalled();
      expect(client.getList).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "host route",
      new Headers({ "x-drts-fleet-pathname": "/host/vehicles" }),
    ],
    [
      "host header on detail route",
      new Headers({
        "x-drts-fleet-pathname": "/supply/submissions/sub-1",
        "x-host-partner-id": "host-partner-1",
      }),
    ],
  ])(
    "preserves hostOnly mode for %s with empty fleetNav and no badge reads",
    async (_label, requestHeaders) => {
      mockRequestHeaders = requestHeaders;
      const tree = await RootLayout({ children: null });
      const shell = elements(tree).find(
        (element) => element.type === FleetPortalShell,
      );
      expect(shell).toBeDefined();
      expect(shell!.props.hostOnly).toBe(true);
      expect(shell!.props.fleetNav).toEqual([]);
      expect(client.listFleetPortalSupplySubmissions).not.toHaveBeenCalled();
      expect(client.listFleetPortalDrivers).not.toHaveBeenCalled();
      expect(client.getList).not.toHaveBeenCalled();
    },
  );
});
