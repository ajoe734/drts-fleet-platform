import EvidencePage from "../../../apps/roc-console-web/app/evidence/page";
import ReportsPage from "../../../apps/roc-console-web/app/reports/page";
import { getServerLocale } from "../../../apps/roc-console-web/lib/server-locale";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import {
  buildUiReadModelList,
  buildUiReadModelResource,
} from "../../../apps/api/src/common/ui-read-model";
import {
  submitRocWriteAction,
  receiptTrackingNumber,
} from "../../../apps/roc-console-web/lib/action-runtime";
import { RocRefreshBanner } from "../../../apps/roc-console-web/components/roc-screen-primitives";
import { supportsRocEvidenceClaim } from "../../../apps/roc-console-web/lib/roc-evidence-boundary";
import {
  FALLBACK_ALERTS,
  FALLBACK_OVERVIEW,
  FALLBACK_PROVIDER_HEALTH,
  FALLBACK_TAKEOVERS,
  FALLBACK_VEHICLES,
} from "../../../apps/roc-console-web/lib/roc-fixtures";
import {
  getRocAlertsPageData,
  getRocHandoverPageData,
  getRocIncidentsPageData,
  getRocOverviewPageData,
  getRocVehiclesPageData,
  getRocTakeoverPageData,
  getRocEvidencePageData,
  getRocReportsPageData,
  getRocVehicleDetailPageData,
} from "../../../apps/roc-console-web/lib/roc-page-data";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("../../../apps/roc-console-web/lib/api-client", () => ({
  getRocClient: () => ({ post }),
}));
vi.mock("../../../apps/roc-console-web/lib/api-client.server", () => ({
  getServerRocClient: async () => ({ get }),
}));

vi.mock("../../../apps/roc-console-web/lib/server-locale", () => ({
  getServerLocale: vi.fn(),
}));

const options = { source: "sandbox", staleAfterMs: 5000 } as const;
const responses = {
  "/api/roc/overview": buildUiReadModelResource(FALLBACK_OVERVIEW, options),
  "/api/roc/takeovers": buildUiReadModelList(FALLBACK_TAKEOVERS, options),
  "/api/roc/vehicles": buildUiReadModelList(FALLBACK_VEHICLES, options),
  "/api/roc/alerts": buildUiReadModelList(FALLBACK_ALERTS, options),
  "/api/roc/provider-health": buildUiReadModelResource(
    FALLBACK_PROVIDER_HEALTH,
    options,
  ),
};
beforeEach(() => {
  get
    .mockReset()
    .mockImplementation(
      async (path: keyof typeof responses) => responses[path],
    );
});

it.each([
  // takeovers, vehicles, alerts, evidence scope, report scope (no vehicles)
  ["live", "live", "sandbox", "simulation", "simulation"],
  ["cache", "sandbox", "cache", "simulation", "unverified"],
  ["sandbox", "sandbox", "sandbox", "simulation", "simulation"],
  ["live", "cache", "static", "unverified", "unverified"],
  ["live", "live", "offline", "simulation", "simulation"],
] as const)(
  "renders both locales for takeovers=%s vehicles=%s alerts=%s",
  async (takeovers, vehicles, alerts, evidenceScope, reportScope) => {
    const sources = {
      "/api/roc/takeovers": takeovers,
      "/api/roc/vehicles": vehicles,
      "/api/roc/alerts": alerts,
    };
    get.mockImplementation(async (path: keyof typeof sources) => {
      const source = sources[path];
      if (source === "offline") throw new Error("offline");
      const response = responses[path];
      return { ...response, refresh: { ...response.refresh, source } };
    });

    const evidence = await getRocEvidencePageData();
    const reports = await getRocReportsPageData();
    for (const [data, rows, scope, Page] of [
      [evidence, evidence.evidence, evidenceScope, EvidencePage],
      [reports, reports.reports, reportScope, ReportsPage],
    ] as const) {
      expect(data.refresh).toEqual({
        ...responses["/api/roc/takeovers"].refresh,
        source: takeovers,
      });
      expect(data.usingFallback).toBe(alerts === "offline");
      expect(data.evidenceScope).toBe(scope);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.evidenceScope).toBe(scope);
      expect(supportsRocEvidenceClaim(data, "real_vehicle")).toBe(false);
      const simulated = scope === "simulation";
      expect.soft(supportsRocEvidenceClaim(data, "simulation")).toBe(simulated);
      for (const locale of ["zh", "en"] as const) {
        vi.mocked(getServerLocale).mockResolvedValue(locale);
        const html = renderToStaticMarkup(await Page());
        const zh = locale === "zh";
        expect
          .soft(html.includes(zh ? "模擬資料" : "Simulation only"))
          .toBe(simulated);
        expect
          .soft(html.includes(zh ? "資料來源尚未核實" : "Source unverified"))
          .toBe(!simulated);
        expect(html.includes(zh ? "畫面含範例資料" : "sample records")).toBe(
          alerts === "offline",
        );
        expect(html).toContain(
          zh
            ? "不可用於實車驗收"
            : "cannot be used for real vehicle acceptance",
        );
      }
    }
    if (alerts !== "offline") {
      expect(evidence.evidence[0].availableActions[0].descriptor.action).toBe(
        "start-evidence-freeze",
      );
    }
  },
);

it("keeps a secondary sandbox warning when there are no rows", async () => {
  get.mockImplementation(async (path: keyof typeof responses) =>
    path === "/api/roc/takeovers"
      ? buildUiReadModelList([], { ...options, source: "live" })
      : responses[path],
  );
  vi.mocked(getServerLocale).mockResolvedValue("en");
  for (const Page of [EvidencePage, ReportsPage]) {
    expect(renderToStaticMarkup(await Page())).toContain("Simulation only");
  }
});

it("includes secondary alerts across other multi-source ROC pages", async () => {
  get.mockImplementation(async (path: keyof typeof responses) => {
    const response = responses[path];
    return path === "/api/roc/alerts"
      ? response
      : { ...response, refresh: { ...response.refresh, source: "live" } };
  });
  for (const data of await Promise.all([
    getRocOverviewPageData(),
    getRocVehiclesPageData(),
    getRocVehicleDetailPageData("AV-7715"),
    getRocTakeoverPageData(),
    getRocIncidentsPageData(),
    getRocHandoverPageData(),
  ])) {
    expect(data.refresh.source).toBe("live");
    expect(data.usingFallback).toBe(false);
    expect(data.evidenceScope).toBe("simulation");
    expect(supportsRocEvidenceClaim(data, "real_vehicle")).toBe(false);
  }
});

it("labels even a fresh, successful sandbox read as simulation", async () => {
  const data = await getRocEvidencePageData();
  expect(data.usingFallback).toBe(false);
  expect(data.refresh).toMatchObject({
    source: "sandbox",
    dataFreshness: "fresh",
  });
  const html = renderToStaticMarkup(<RocRefreshBanner {...data} locale="zh" />);
  expect(html).toContain("模擬");
  expect(html).toContain("不可用於實車驗收");
});

it("keeps sealed fixture files in simulation even on a successful vehicle lookup", async () => {
  get.mockImplementation(async (path: keyof typeof responses) => {
    const response = responses[path];
    return { ...response, refresh: { ...response.refresh, source: "live" } };
  });
  const data = await getRocVehicleDetailPageData("AV-7720");
  expect(data.usingFallback).toBe(false);
  expect(data.evidenceScope).toBe("simulation");
  expect(supportsRocEvidenceClaim(data, "real_vehicle")).toBe(false);
  const withoutFiles = await getRocVehicleDetailPageData("AV-7715");
  expect(withoutFiles.evidenceFiles).toEqual([]);
  expect(withoutFiles.evidenceScope).toBe("unverified");
  expect(data.evidenceFiles).toContainEqual(
    expect.objectContaining({
      source: "device_recorded",
      status: "sealed",
      evidenceScope: "simulation",
    }),
  );
});

it("does not infer recorder capture from an absent ROC response", async () => {
  get.mockResolvedValueOnce(
    buildUiReadModelList(
      [
        {
          ...FALLBACK_TAKEOVERS[0],
          teslaEvent: null,
          rocTakeoverResponse: null,
        },
      ],
      options,
    ),
  );
  const data = await getRocEvidencePageData();
  expect(data.evidence[0].sources).toEqual([
    "not_exposed_by_provider",
    "operator_reported",
  ]);
});

it("keeps ready report packages scoped to simulation", async () => {
  const data = await getRocReportsPageData();
  expect(data.reports).toContainEqual(
    expect.objectContaining({
      status: "ready",
      evidenceScope: "simulation",
    }),
  );
});

it("preserves backend freeze descriptors, three sources and investigation links", async () => {
  const data = await getRocEvidencePageData();
  const item = data.evidence[0];
  expect(item).toMatchObject({
    evidenceScope: "simulation",
    investigationLink: FALLBACK_TAKEOVERS[0].investigationLink,
    sources: ["tesla_provided", "operator_reported", "roc_assessed"],
  });
  expect(item.availableActions).toMatchObject([
    {
      path: "/api/roc/alerts/roc-alert-discrepancy-tko_0215/start-evidence-freeze",
      descriptor: {
        action: "start-evidence-freeze",
        enabled: true,
        requiresReason: true,
      },
    },
  ]);
  expect(supportsRocEvidenceClaim(data, "real_vehicle")).toBe(false);
});

it("forwards the freeze request and preserves the server receipt or rejection", async () => {
  const data = await getRocEvidencePageData();
  const item = data.evidence[0].availableActions[0];
  const request = { ...item, action: item.descriptor };
  const receipt = {
    actionId: "freeze-001",
    auditId: "audit-freeze-001",
    resourceType: item.resourceType,
    resourceId: item.resourceId,
    status: "completed",
    message: "Evidence freeze started",
  };
  post
    .mockResolvedValueOnce(receipt)
    .mockRejectedValueOnce(new Error("denied"));
  const result = await submitRocWriteAction(request);
  expect(post).toHaveBeenCalledWith(item.path, {
    body: { reason: item.reason },
  });
  expect(result).toEqual(receipt);
  expect(receiptTrackingNumber(result)).toBe(receipt.auditId);
  await expect(submitRocWriteAction(request)).rejects.toThrow("denied");
});

it.each(["live", "cache", "static"] as const)(
  "does not trust %s refresh or self-declared real_vehicle labels",
  async (source) => {
    get.mockImplementation(async (path: keyof typeof responses) => {
      const response = responses[path];
      return {
        ...response,
        refresh: { ...response.refresh, source },
        ...("items" in response && {
          items: response.items.map((item) => ({
            ...item,
            evidenceScope: "real_vehicle",
          })),
        }),
      };
    });
    const data = await getRocEvidencePageData();
    expect(data.usingFallback).toBe(false);
    expect(data.evidence[0].evidenceScope).toBe("unverified");
    expect(supportsRocEvidenceClaim(data, "real_vehicle")).toBe(false);
    expect(supportsRocEvidenceClaim(data, "simulation")).toBe(false);
    const html = renderToStaticMarkup(
      <RocRefreshBanner {...data} locale="en" />,
    );
    expect(html).toContain("Source unverified");
    expect(html).toContain("cannot be used for real vehicle acceptance");
  },
);

it("retains stale warnings and limits mixed fallback reads to simulation", async () => {
  get.mockImplementation(async (path: keyof typeof responses) => {
    if (path === "/api/roc/alerts") throw new Error("offline");
    const response = responses[path];
    return {
      ...response,
      refresh: { ...response.refresh, source: "live", dataFreshness: "stale" },
    };
  });
  const data = await getRocEvidencePageData();
  expect(data.usingFallback).toBe(true);
  expect(data.refresh.source).toBe("live");
  expect(data.evidence[0].evidenceScope).toBe("simulation");
  expect(supportsRocEvidenceClaim(data, "real_vehicle")).toBe(false);
  const html = renderToStaticMarkup(<RocRefreshBanner {...data} locale="en" />);
  expect(html).toContain("Simulation only");
  expect(html).toContain("sample records");
  expect(html).toContain("not fully fresh");
  expect(data.evidence.flatMap((item) => item.availableActions)).toEqual([]);
});

it("does not offer writes from fallback alerts or matched fixture subjects", async () => {
  get.mockRejectedValue(new Error("offline"));
  const alerts = await getRocAlertsPageData();
  expect(alerts.alerts.length).toBeGreaterThan(0);
  expect(alerts.alerts.flatMap((item) => item.availableActions)).toEqual([]);

  get.mockImplementation(async (path: keyof typeof responses) => {
    if (path === "/api/roc/alerts") return responses[path];
    throw new Error("offline");
  });
  const takeover = await getRocTakeoverPageData();
  const vehicle = await getRocVehicleDetailPageData("AV-7732");
  const evidence = await getRocEvidencePageData();
  for (const page of [takeover, vehicle]) {
    expect(page.alerts.length).toBeGreaterThan(0);
    expect(page.alerts.flatMap((item) => item.availableActions)).toEqual([]);
  }
  expect(evidence.evidence.flatMap((item) => item.availableActions)).toEqual(
    [],
  );
});
